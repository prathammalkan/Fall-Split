import { lazy, Suspense, useEffect, useState, useCallback } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import {
  Plus,
  ChevronRight,
  Bell,
  Users,
  ArrowUpRight,
  ArrowDownLeft,
  RefreshCw,
  Handshake,
  Clock,
  AlertTriangle,
  CheckCircle2,
  Check,
  X,
  Layers,
  Activity,
  Wallet,
  Receipt,
} from 'lucide-react';
import { format } from 'date-fns';
import { useAuth } from '../../context/AuthContext';
import { readCache, writeCache, invalidateLedgerCaches, CacheKey } from '../../lib/pageCache';
import { supabase, db } from '../../lib/supabase';
import { formatINR } from '../../lib/formatINR';
import { syncAppBadge } from '../../lib/pushNotifications';
import { toSafeErrorMessage } from '../../lib/errorMessages';
import { parseLocalDate } from '../../lib/date';
import { Avatar } from '../../components/ui/Avatar';
import { Spinner } from '../../components/ui/Spinner';
import { LogoFull } from '../../components/brand/Logo';
import { PwaInstallCard } from '../../components/ui/PwaInstallCard';
import { SheetDialog } from '../../components/ui/SheetDialog';
import type { QuickSettleCandidate } from '../../components/ui/QuickSettleModal';
import type { Group, Profile } from '../../types';

const QuickSettleModal = lazy(() =>
  import('../../components/ui/QuickSettleModal').then((m) => ({ default: m.QuickSettleModal }))
);

interface FriendBalance {
  userId: string;
  profile: Profile;
  netPaise: number; // positive = they owe you, negative = you owe them
}

interface HomeData {
  netPaise: number; // overall: positive = you are owed, negative = you owe
  owedToPaise: number; // total others owe you (confirmed)
  owingPaise: number; // total you owe others (confirmed)
  youOwe: FriendBalance[]; // negative netPaise: you owe them
  owedToYou: FriendBalance[]; // positive netPaise: they owe you
}

// Requirement E: Pending Action items
interface PendingApprovalExpense {
  id: string;
  title: string;
  amount_paise: number;
  creator_name: string;
  created_at: string;
}

interface SubmittedAwaitingExpense {
  id: string;
  title: string;
  amount_paise: number;
  approved_count: number;
  total_participants: number;
  created_at: string;
}

interface DisputedExpenseItem {
  id: string;
  title: string;
  amount_paise: number;
  dispute_category: string | null;
  dispute_reason: string | null;
  created_at: string;
}

interface PendingSettlementNotice {
  id: string;
  payer_id: string;
  payer_name: string;
  recipient_id: string;
  recipient_name: string;
  amount_paise: number;
  created_at: string;
  type: 'incoming' | 'outgoing';
}

type LoadState = 'loading' | 'loaded' | 'error' | 'empty';

interface HomeSnapshot {
  data: HomeData;
  awaitingMyApproval: PendingApprovalExpense[];
  submittedAwaiting: SubmittedAwaitingExpense[];
  disputedExpenses: DisputedExpenseItem[];
  pendingSettlements: PendingSettlementNotice[];
  unreadCount: number;
  refreshedAt: number;
}

interface HomeGroupSummary {
  group: Group;
}

interface HomeRecentExpense {
  id: string;
  title: string;
  amount_paise: number;
  expense_date: string;
  status: string;
}

interface PersonQuickExpense {
  id: string;
  title: string;
  amount_paise: number;
  expense_date: string;
}

interface GroupBalanceRow {
  other_user_id: string;
  net_paise: number;
  display_name: string;
  avatar_url: string | null;
}

export function HomePage() {
  const { user, profile, emailVerified, resendVerificationEmail } = useAuth();
  const navigate = useNavigate();
  const [data, setData] = useState<HomeData | null>(null);
  const [loadState, setLoadState] = useState<LoadState>('loading');
  const [refreshing, setRefreshing] = useState(false);
  const [unreadCount, setUnreadCount] = useState(0);
  const [lastRefreshed, setLastRefreshed] = useState<Date | null>(null);
  const [showAllYouOwe, setShowAllYouOwe] = useState(false);
  const [showAllOwedToYou, setShowAllOwedToYou] = useState(false);

  // Command Hub interactive workspace state
  const [hubTab, setHubTab] = useState<'balances' | 'groups' | 'recent'>('balances');
  const [balanceFilter, setBalanceFilter] = useState<'all' | 'pay' | 'receive'>('all');
  const [homeGroups, setHomeGroups] = useState<HomeGroupSummary[] | null>(null);
  const [homeGroupsLoading, setHomeGroupsLoading] = useState(false);
  const [homeRecent, setHomeRecent] = useState<HomeRecentExpense[] | null>(null);
  const [homeRecentLoading, setHomeRecentLoading] = useState(false);

  // Slide-up interactive drawers directly from Home
  const [settleTargetId, setSettleTargetId] = useState<string | null>(null);
  const [settleOpen, setSettleOpen] = useState(false);
  const [selectedPerson, setSelectedPerson] = useState<FriendBalance | null>(null);
  const [personRecent, setPersonRecent] = useState<PersonQuickExpense[]>([]);
  const [personRecentLoading, setPersonRecentLoading] = useState(false);
  const [nudgeBusy, setNudgeBusy] = useState(false);
  const [nudgeStatus, setNudgeStatus] = useState<string | null>(null);

  const [selectedGroup, setSelectedGroup] = useState<Group | null>(null);
  const [groupBalances, setGroupBalances] = useState<GroupBalanceRow[]>([]);
  const [groupBalancesLoading, setGroupBalancesLoading] = useState(false);

  // Requirement E state
  const [awaitingMyApproval, setAwaitingMyApproval] = useState<PendingApprovalExpense[]>([]);
  const [submittedAwaiting, setSubmittedAwaiting] = useState<SubmittedAwaitingExpense[]>([]);
  const [disputedExpenses, setDisputedExpenses] = useState<DisputedExpenseItem[]>([]);
  const [pendingSettlements, setPendingSettlements] = useState<PendingSettlementNotice[]>([]);
  const [actionLoading, setActionLoading] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [partialLoadError, setPartialLoadError] = useState<string | null>(null);
  const [resendState, setResendState] = useState<'idle' | 'sending' | 'sent' | 'error'>('idle');
  const [resendMessage, setResendMessage] = useState<string | null>(null);

  const applySnapshot = useCallback((snap: HomeSnapshot) => {
    setData(snap.data);
    setAwaitingMyApproval(snap.awaitingMyApproval);
    setSubmittedAwaiting(snap.submittedAwaiting);
    setDisputedExpenses(snap.disputedExpenses);
    setPendingSettlements(snap.pendingSettlements);
    setUnreadCount(snap.unreadCount);
    setLastRefreshed(new Date(snap.refreshedAt));
  }, []);

  const loadHomeData = useCallback(
    async (forceRefresh = false) => {
      if (!user) return;
      const userId = user.id;
      const { data: cached, isStale } = readCache<HomeSnapshot>(userId, CacheKey.homeBalances);
      if (cached !== null) {
        applySnapshot(cached);
        setLoadState('loaded');
        if (!isStale && !forceRefresh) {
          return;
        }
        setRefreshing(true);
      } else {
        setLoadState('loading');
      }

      setPartialLoadError(null);
      try {
        // Run balances RPC, pending action queries, and unread count in parallel
        const [balancesRes, settlementsRes, approvalsRes, submittedRes, disputedRes, unreadRes] =
          await Promise.all([
            supabase.rpc('get_friend_balances'),
            Promise.resolve(
              supabase
                .from('settlements')
                .select(
                  `
            id, payer_id, recipient_id, amount_paise, created_at, status,
            payer:payer_id (display_name),
            recipient:recipient_id (display_name)
          `
                )
                .or(`payer_id.eq.${user.id},recipient_id.eq.${user.id}`)
                .in('status', ['proposed', 'pending'])
                .order('created_at', { ascending: false })
            ).catch((err: unknown) => ({ data: null, error: err })),
            Promise.resolve(
              supabase
                .from('expense_approvals')
                .select(
                  `
            id, expense_id, status, created_at,
            expenses (
              id, title, amount_paise, creator_id,
              creator:creator_id (display_name)
            )
          `
                )
                .eq('user_id', user.id)
                .eq('status', 'pending')
            ).catch((err: unknown) => ({ data: null, error: err })),
            Promise.resolve(
              supabase
                .from('expenses')
                .select(
                  `
            id, title, amount_paise, created_at, status,
            approvals:expense_approvals (id, status)
          `
                )
                .eq('creator_id', user.id)
                .eq('status', 'pending_approval')
            ).catch((err: unknown) => ({ data: null, error: err })),
            Promise.resolve(
              supabase
                .from('expenses')
                .select(
                  `
            id, title, amount_paise, created_at, status,
            approvals:expense_approvals (dispute_category, dispute_reason)
          `
                )
                .eq('creator_id', user.id)
                .eq('status', 'disputed')
            ).catch((err: unknown) => ({ data: null, error: err })),
            Promise.resolve(
              supabase
                .from('notifications')
                .select('id', { count: 'exact', head: true })
                .eq('user_id', user.id)
                .is('read_at', null)
            ).catch((err: unknown) => ({ count: 0, error: err })),
          ]);

        if (balancesRes.error) throw balancesRes.error;
        if (
          settlementsRes.error ||
          approvalsRes.error ||
          submittedRes.error ||
          disputedRes.error ||
          (unreadRes as { error?: unknown }).error
        ) {
          setPartialLoadError('Some pending actions could not be refreshed.');
        }

        const rawBalances = (balancesRes.data ?? []) as {
          other_user_id: string;
          net_paise: number;
        }[];
        let homeData: HomeData = {
          netPaise: 0,
          owedToPaise: 0,
          owingPaise: 0,
          youOwe: [],
          owedToYou: [],
        };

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

          let owedToPaise = 0;
          let owingPaise = 0;
          const youOwe: FriendBalance[] = [];
          const owedToYou: FriendBalance[] = [];

          for (const b of rawBalances) {
            if (Math.abs(b.net_paise) < 1) continue;
            const prof = profileMap.get(b.other_user_id);
            if (!prof) continue;

            const entry: FriendBalance = {
              userId: b.other_user_id,
              profile: prof,
              netPaise: b.net_paise,
            };

            if (b.net_paise > 0) {
              owedToPaise += b.net_paise;
              owedToYou.push(entry);
            } else {
              owingPaise += Math.abs(b.net_paise);
              youOwe.push(entry);
            }
          }

          owedToYou.sort((a, b) => b.netPaise - a.netPaise);
          youOwe.sort((a, b) => Math.abs(b.netPaise) - Math.abs(a.netPaise));

          homeData = {
            netPaise: owedToPaise - owingPaise,
            owedToPaise,
            owingPaise,
            youOwe,
            owedToYou,
          };
        }

        interface RawSettlementRow {
          id: string;
          payer_id: string;
          recipient_id: string;
          amount_paise: number;
          created_at: string;
          payer: { display_name: string } | null;
          recipient: { display_name: string } | null;
        }
        const nextPendingSettlements: PendingSettlementNotice[] = (
          (settlementsRes.data ?? []) as unknown as RawSettlementRow[]
        ).map((s) => ({
          id: s.id,
          payer_id: s.payer_id,
          payer_name: s.payer?.display_name ?? 'Friend',
          recipient_id: s.recipient_id,
          recipient_name: s.recipient?.display_name ?? 'Friend',
          amount_paise: s.amount_paise,
          created_at: s.created_at,
          type: s.recipient_id === user.id ? 'incoming' : 'outgoing',
        }));

        interface RawApprovalJoin {
          id: string;
          expense_id: string;
          status: string;
          created_at: string;
          expenses: {
            id: string;
            title: string;
            amount_paise: number;
            creator_id: string;
            creator: { display_name: string } | null;
          } | null;
        }
        const nextAwaitingMyApproval: PendingApprovalExpense[] = (
          (approvalsRes.data ?? []) as unknown as RawApprovalJoin[]
        )
          .filter((a) => a.expenses != null)
          .map((a) => ({
            id: a.expenses!.id,
            title: a.expenses!.title,
            amount_paise: a.expenses!.amount_paise,
            creator_name: a.expenses!.creator?.display_name ?? 'Friend',
            created_at: a.created_at,
          }));

        interface RawSubmittedRow {
          id: string;
          title: string;
          amount_paise: number;
          created_at: string;
          approvals: Array<{ id: string; status: string }>;
        }
        const nextSubmittedAwaiting: SubmittedAwaitingExpense[] = (
          (submittedRes.data ?? []) as unknown as RawSubmittedRow[]
        ).map((s) => ({
          id: s.id,
          title: s.title,
          amount_paise: s.amount_paise,
          approved_count: s.approvals?.filter((a) => a.status === 'approved').length ?? 0,
          total_participants: s.approvals?.length ?? 0,
          created_at: s.created_at,
        }));

        interface RawDisputedRow {
          id: string;
          title: string;
          amount_paise: number;
          created_at: string;
          approvals: Array<{ dispute_category: string | null; dispute_reason: string | null }>;
        }
        const nextDisputed: DisputedExpenseItem[] = (
          (disputedRes.data ?? []) as unknown as RawDisputedRow[]
        ).map((d) => ({
          id: d.id,
          title: d.title,
          amount_paise: d.amount_paise,
          dispute_category: d.approvals?.[0]?.dispute_category ?? null,
          dispute_reason: d.approvals?.[0]?.dispute_reason ?? null,
          created_at: d.created_at,
        }));

        const nextUnreadCount = (unreadRes as { count?: number | null }).count ?? 0;

        const snapshot: HomeSnapshot = {
          data: homeData,
          awaitingMyApproval: nextAwaitingMyApproval,
          submittedAwaiting: nextSubmittedAwaiting,
          disputedExpenses: nextDisputed,
          pendingSettlements: nextPendingSettlements,
          unreadCount: nextUnreadCount,
          refreshedAt: Date.now(),
        };

        applySnapshot(snapshot);
        writeCache(userId, CacheKey.homeBalances, snapshot);
        void syncAppBadge(nextUnreadCount);
        setLoadState('loaded');
      } catch {
        if (cached === null) {
          setLoadState('error');
        }
      } finally {
        setRefreshing(false);
      }
    },
    [user, applySnapshot]
  );

  useEffect(() => {
    void Promise.resolve().then(() => loadHomeData());
    const handleRefreshEvent = () => {
      void loadHomeData(true);
      setHomeGroups(null);
      setHomeRecent(null);
    };
    window.addEventListener('fs:push-received', handleRefreshEvent);
    window.addEventListener('fs:ledger-updated', handleRefreshEvent);
    return () => {
      window.removeEventListener('fs:push-received', handleRefreshEvent);
      window.removeEventListener('fs:ledger-updated', handleRefreshEvent);
    };
  }, [loadHomeData]);

  // Lazily fetch Groups or Recent tab data only when selected on Home
  useEffect(() => {
    if (!user?.id) return;
    if (hubTab === 'groups' && homeGroups === null && !homeGroupsLoading) {
      let cancelled = false;
      setHomeGroupsLoading(true);
      void (async () => {
        try {
          const { data: gmData } = await supabase
            .from('group_members')
            .select('group_id, groups (*)')
            .eq('user_id', user.id)
            .is('removed_at', null);
          const list = ((gmData ?? []) as unknown as { groups: Group | null }[])
            .map((r) => r.groups)
            .filter((g): g is Group => Boolean(g && !g.archived_at))
            .map((group) => ({ group }));
          if (!cancelled) setHomeGroups(list);
        } catch {
          if (!cancelled) setHomeGroups([]);
        } finally {
          if (!cancelled) setHomeGroupsLoading(false);
        }
      })();
      return () => {
        cancelled = true;
      };
    }

    if (hubTab === 'recent' && homeRecent === null && !homeRecentLoading) {
      let cancelled = false;
      setHomeRecentLoading(true);
      void (async () => {
        try {
          const { data: expData } = await supabase
            .from('expenses')
            .select('id, title, amount_paise, expense_date, status')
            .in('status', ['active', 'confirmed', 'pending_approval', 'disputed'])
            .order('expense_date', { ascending: false })
            .order('created_at', { ascending: false })
            .limit(8);
          if (!cancelled) setHomeRecent((expData ?? []) as HomeRecentExpense[]);
        } catch {
          if (!cancelled) setHomeRecent([]);
        } finally {
          if (!cancelled) setHomeRecentLoading(false);
        }
      })();
      return () => {
        cancelled = true;
      };
    }
  }, [hubTab, user?.id, homeGroups, homeGroupsLoading, homeRecent, homeRecentLoading]);

  const openPersonDrawer = (person: FriendBalance) => {
    setSelectedPerson(person);
    setNudgeStatus(null);
    setPersonRecent([]);
    if (!user?.id) return;
    setPersonRecentLoading(true);
    void (async () => {
      try {
        const { data: rawExps } = await supabase
          .from('expenses')
          .select(
            'id, title, amount_paise, expense_date, expense_payers(user_id), expense_shares(user_id)'
          )
          .in('status', ['active', 'confirmed', 'pending_approval', 'disputed'])
          .order('expense_date', { ascending: false })
          .limit(25);
        interface SharedScanRow {
          id: string;
          title: string;
          amount_paise: number;
          expense_date: string;
          expense_payers: Array<{ user_id: string }>;
          expense_shares: Array<{ user_id: string }>;
        }
        const shared = ((rawExps ?? []) as unknown as SharedScanRow[])
          .filter((e) => {
            const ids = new Set([
              ...(e.expense_payers?.map((p) => p.user_id) ?? []),
              ...(e.expense_shares?.map((s) => s.user_id) ?? []),
            ]);
            return ids.has(user.id) && ids.has(person.userId);
          })
          .slice(0, 3)
          .map((e) => ({
            id: e.id,
            title: e.title,
            amount_paise: e.amount_paise,
            expense_date: e.expense_date,
          }));
        setPersonRecent(shared);
      } catch {
        setPersonRecent([]);
      } finally {
        setPersonRecentLoading(false);
      }
    })();
  };

  const handleSendNudge = async (friendId: string) => {
    if (!user?.id || nudgeBusy) return;
    setNudgeBusy(true);
    setNudgeStatus(null);
    try {
      const { error: err } = await db.rpc('send_payment_reminder', { p_friend_id: friendId });
      if (err) {
        setNudgeStatus(toSafeErrorMessage(err, 'Could not send reminder right now.'));
      } else {
        setNudgeStatus('Payment nudge sent!');
      }
    } catch (err) {
      setNudgeStatus(toSafeErrorMessage(err, 'Could not send reminder right now.'));
    } finally {
      setNudgeBusy(false);
    }
  };

  const openGroupDrawer = (grp: Group) => {
    setSelectedGroup(grp);
    setGroupBalances([]);
    setGroupBalancesLoading(true);
    void (async () => {
      try {
        const { data: gbRows } = await db.rpc('get_group_balances', { p_group_id: grp.id });
        const raw = (gbRows ?? []) as { other_user_id: string; net_paise: number }[];
        if (raw.length === 0) {
          setGroupBalances([]);
          return;
        }
        const { data: profs } = await supabase
          .from('discoverable_profiles')
          .select('id, display_name, avatar_url')
          .in(
            'id',
            raw.map((r) => r.other_user_id)
          );
        const profMap = new Map(
          ((profs ?? []) as { id: string; display_name: string; avatar_url: string | null }[]).map(
            (p) => [p.id, p]
          )
        );
        setGroupBalances(
          raw.map((r) => ({
            other_user_id: r.other_user_id,
            net_paise: Number(r.net_paise),
            display_name: profMap.get(r.other_user_id)?.display_name ?? 'Member',
            avatar_url: profMap.get(r.other_user_id)?.avatar_url ?? null,
          }))
        );
      } catch {
        setGroupBalances([]);
      } finally {
        setGroupBalancesLoading(false);
      }
    })();
  };

  // Recipient action for quick settlement response (optimistic update)
  const handleQuickSettlementResponse = async (
    settlementId: string,
    action: 'confirm' | 'reject'
  ) => {
    if (!user) return;
    const prevSettlements = pendingSettlements;
    setActionLoading(settlementId);
    setActionError(null);
    setPendingSettlements((prev) => prev.filter((s) => s.id !== settlementId));
    try {
      const { error } = await db.rpc('respond_to_settlement', {
        p_settlement_id: settlementId,
        p_action: action,
      });
      if (error) throw error;
      invalidateLedgerCaches(user.id);
      await loadHomeData(true);
    } catch (err) {
      setPendingSettlements(prevSettlements);
      setActionError(toSafeErrorMessage(err, 'Could not update settlement. Please try again.'));
    } finally {
      setActionLoading(null);
    }
  };

  // Inline 1-tap expense approval (optimistic removal + cache invalidation)
  const handleQuickApproveExpense = async (expenseId: string) => {
    if (!user) return;
    const prevApprovals = awaitingMyApproval;
    setActionLoading(expenseId);
    setActionError(null);
    setAwaitingMyApproval((prev) => prev.filter((item) => item.id !== expenseId));
    try {
      const { error } = await db.rpc('respond_to_expense_approval', {
        p_expense_id: expenseId,
        p_action: 'approve',
      });
      if (error) throw error;
      invalidateLedgerCaches(user.id);
      await loadHomeData(true);
    } catch (err) {
      setAwaitingMyApproval(prevApprovals);
      setActionError(toSafeErrorMessage(err, 'Could not approve expense. Please try again.'));
    } finally {
      setActionLoading(null);
    }
  };

  const handleResendVerification = async () => {
    if (!user?.email || resendState === 'sending') return;
    setResendState('sending');
    setResendMessage(null);
    const { error } = await resendVerificationEmail(user.email);
    if (error) {
      setResendState('error');
      setResendMessage(
        toSafeErrorMessage(error, 'Could not resend verification email. Please try again.')
      );
      return;
    }
    setResendState('sent');
    setResendMessage('Verification email sent. Check your inbox and spam folder.');
  };

  const isLoading = loadState === 'loading';
  const hasError = loadState === 'error';
  const isEmpty =
    loadState === 'empty' || (data && data.owedToPaise === 0 && data.owingPaise === 0);

  const totalPendingActions =
    awaitingMyApproval.length +
    submittedAwaiting.length +
    disputedExpenses.length +
    pendingSettlements.length;

  const netHeadline = (() => {
    if (!data) return 'Checking your balances…';
    if (data.netPaise > 0) return `You are owed net ${formatINR(data.netPaise)}`;
    if (data.netPaise < 0) return `You owe net ${formatINR(Math.abs(data.netPaise))}`;
    return 'All settled up';
  })();

  const summaryHeadline = (() => {
    if (!data) return 'Checking your balances…';
    if (data.owingPaise === 0 && data.owedToPaise === 0) return "You're all caught up.";
    if (data.owingPaise > 0 && data.owedToPaise > 0) {
      return `You need to pay ${formatINR(data.owingPaise)}. You should receive ${formatINR(data.owedToPaise)}.`;
    }
    if (data.owingPaise > 0) {
      return `You need to pay ${formatINR(data.owingPaise)}.`;
    }
    return `You should receive ${formatINR(data.owedToPaise)}.`;
  })();

  const visibleYouOwe = data ? (showAllYouOwe ? data.youOwe : data.youOwe.slice(0, 5)) : [];
  const visibleOwedToYou = data
    ? showAllOwedToYou
      ? data.owedToYou
      : data.owedToYou.slice(0, 5)
    : [];

  const settleCandidates: QuickSettleCandidate[] = (data?.youOwe ?? []).map((b) => ({
    userId: b.userId,
    displayName: b.profile.display_name,
    username: b.profile.username,
    avatarUrl: b.profile.avatar_url,
    amountOwedPaise: Math.abs(b.netPaise),
  }));

  return (
    <div className="page-content pb-[calc(8rem+env(safe-area-inset-bottom))]">
      {/* Header */}
      <header className="mb-4 flex items-center justify-between gap-2">
        <LogoFull />
        <div className="flex items-center gap-1 rounded-full border border-[var(--surface-glass-border)] bg-[var(--surface-control)] p-1 shadow-xs backdrop-blur-md">
          <button
            onClick={() => void loadHomeData(true)}
            className="btn-ghost min-h-9 rounded-full px-2.5 py-1.5"
            aria-label="Refresh balances"
            disabled={isLoading || refreshing}
          >
            <RefreshCw size={17} className={isLoading || refreshing ? 'animate-spin' : ''} />
          </button>
          <Link
            to="/notifications"
            className="btn-ghost relative min-h-9 rounded-full px-2.5 py-1.5"
            aria-label={unreadCount > 0 ? `Notifications (${unreadCount} unread)` : 'Notifications'}
          >
            <Bell size={18} aria-hidden="true" />
            {unreadCount > 0 && (
              <span
                className="absolute top-1 right-1 flex h-4 min-w-4 items-center justify-center rounded-full bg-[rgb(var(--color-accent-bright))] px-1 text-[10px] font-bold text-white ring-2 ring-[rgb(var(--color-bg-secondary))]"
                aria-hidden="true"
              >
                {unreadCount > 9 ? '9+' : unreadCount}
              </span>
            )}
          </Link>
          <Link
            to="/profile"
            className="flex items-center rounded-full p-0.5 transition-transform active:scale-95"
            aria-label="Open profile and settings"
            title="Profile & settings"
          >
            <Avatar
              src={profile?.avatar_url ?? null}
              name={profile?.display_name ?? user?.email ?? 'Profile'}
              size={28}
            />
          </Link>
        </div>
      </header>

      {/* Email verification warning */}
      {!emailVerified && (
        <div
          className="mb-4 space-y-2 rounded-lg border border-[rgb(var(--color-pending)/0.3)] bg-[rgb(var(--color-pending)/0.1)] p-3"
          role="alert"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-sm text-[rgb(var(--color-pending))]">
              📧 Verify your email to send invites, join groups, and create expenses.
            </p>
            {user?.email && (
              <button
                type="button"
                onClick={() => void handleResendVerification()}
                disabled={resendState === 'sending' || resendState === 'sent'}
                className="btn-secondary px-3 py-1.5 text-xs"
              >
                {resendState === 'sending'
                  ? 'Sending…'
                  : resendState === 'sent'
                    ? 'Email sent'
                    : 'Resend verification'}
              </button>
            )}
          </div>
          {resendMessage && (
            <p
              className={`text-xs ${resendState === 'error' ? 'text-[rgb(var(--color-negative))]' : 'text-[rgb(var(--color-positive))]'}`}
              role="status"
            >
              {resendMessage}
            </p>
          )}
        </div>
      )}

      {partialLoadError && (
        <div
          className="mb-4 flex items-center justify-between gap-2 rounded-lg border border-[rgb(var(--color-pending)/0.3)] bg-[rgb(var(--color-pending)/0.1)] p-3 text-xs text-[rgb(var(--color-pending))]"
          role="status"
        >
          <span>{partialLoadError}</span>
          <button
            type="button"
            onClick={() => void loadHomeData(true)}
            className="font-semibold underline underline-offset-2"
          >
            Retry
          </button>
        </div>
      )}

      {actionError && (
        <div
          className="mb-4 rounded-lg border border-[rgb(var(--color-negative)/0.25)] bg-[rgb(var(--color-negative)/0.08)] p-3 text-xs text-[rgb(var(--color-negative))]"
          role="alert"
        >
          {actionError}
        </div>
      )}

      {/* Error state */}
      {hasError && (
        <div
          className="mb-4 rounded-lg border border-[rgb(var(--color-negative)/0.2)] bg-[rgb(var(--color-negative)/0.08)] p-4"
          role="alert"
        >
          <p className="mb-2 text-sm font-medium text-[rgb(var(--color-negative))]">
            Could not load balances
          </p>
          <p className="text-muted mb-3 text-xs">Check your connection and try again.</p>
          <button onClick={() => void loadHomeData(true)} className="btn-secondary text-sm">
            <RefreshCw size={14} /> Try again
          </button>
        </div>
      )}

      {/* PWA install prompt */}
      <PwaInstallCard variant="banner" />

      {/* Subtle UPI onboarding nudge */}
      {profile && !profile.upi_id && (
        <Link
          to="/profile"
          className="card mb-4 flex items-center justify-between gap-3 p-3 transition-colors hover:border-[rgb(var(--color-accent-bright)/0.45)]"
        >
          <div className="flex min-w-0 items-center gap-2.5">
            <div className="flex h-8 w-8 flex-shrink-0 items-center justify-center rounded-lg bg-[rgb(var(--color-accent-bright)/0.14)]">
              <Wallet
                size={16}
                className="text-[rgb(var(--color-accent-text))]"
                aria-hidden="true"
              />
            </div>
            <span className="text-secondary truncate text-xs font-medium">
              Add your UPI ID to receive instant payments
            </span>
          </div>
          <ChevronRight size={16} className="text-muted flex-shrink-0" aria-hidden="true" />
        </Link>
      )}

      {/* Balance hero card */}
      {!isLoading && !hasError && data && (data.owedToPaise > 0 || data.owingPaise > 0) && (
        <div className="balance-hero mb-4" aria-label="Overall balance summary" aria-live="polite">
          <div className="relative">
            <div className="mb-2 flex items-center justify-between gap-2">
              <p className="text-[11px] font-bold tracking-[0.12em] text-white/75 uppercase">
                Net balance
              </p>
              <span
                className={`inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-[11px] font-semibold backdrop-blur-xs ${
                  data.netPaise > 0
                    ? 'bg-emerald-400/20 text-emerald-100 ring-1 ring-emerald-300/30'
                    : data.netPaise < 0
                      ? 'bg-rose-400/20 text-rose-100 ring-1 ring-rose-300/30'
                      : 'bg-white/15 text-white'
                }`}
              >
                {data.netPaise > 0 ? 'In your favor' : data.netPaise < 0 ? 'Net due' : 'Balanced'}
              </span>
            </div>
            <p className="mb-1 text-3xl leading-tight font-extrabold tracking-tight text-white tabular-nums">
              {netHeadline}
            </p>
            <p className="mb-5 max-w-sm text-sm leading-snug text-white/80">{summaryHeadline}</p>

            {/* Proportion visual bar */}
            <div
              className="mb-4 flex h-1.5 w-full overflow-hidden rounded-full bg-white/15"
              aria-hidden="true"
            >
              <div
                className="h-full bg-emerald-400 transition-all duration-300"
                style={{
                  width: `${Math.round(
                    (data.owedToPaise / Math.max(1, data.owedToPaise + data.owingPaise)) * 100
                  )}%`,
                }}
              />
              <div
                className="h-full bg-rose-400 transition-all duration-300"
                style={{
                  width: `${Math.round(
                    (data.owingPaise / Math.max(1, data.owedToPaise + data.owingPaise)) * 100
                  )}%`,
                }}
              />
            </div>

            <div className="grid grid-cols-2 gap-3 rounded-xl bg-black/25 p-3 ring-1 ring-white/10 backdrop-blur-xs">
              <div className="stat-item">
                <p className="mb-0.5 text-[11px] font-medium text-white/65">You need to pay</p>
                <p className="text-base font-bold text-rose-200 tabular-nums sm:text-lg">
                  {formatINR(data.owingPaise)}
                </p>
              </div>
              <div className="stat-item border-l border-white/15 pl-3">
                <p className="mb-0.5 text-[11px] font-medium text-white/65">You should receive</p>
                <p className="text-base font-bold text-emerald-200 tabular-nums sm:text-lg">
                  {formatINR(data.owedToPaise)}
                </p>
              </div>
            </div>

            {/* Embedded Action Pills right inside Hero */}
            <div className="mt-3.5 grid grid-cols-3 gap-2">
              <button
                type="button"
                onClick={() => window.dispatchEvent(new CustomEvent('fs:open-quick-split'))}
                className="inline-flex min-h-10 items-center justify-center gap-1.5 rounded-xl bg-white px-2.5 py-2 text-xs font-bold text-[#7c2d12] shadow-xs transition-all hover:opacity-95 active:scale-95"
              >
                <Plus size={14} strokeWidth={2.6} aria-hidden="true" />
                <span>Split</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  if (settleCandidates.length > 0) {
                    setSettleTargetId(null);
                    setSettleOpen(true);
                  } else {
                    navigate('/settlements');
                  }
                }}
                className="inline-flex min-h-10 items-center justify-center gap-1.5 rounded-xl border border-white/25 bg-white/15 px-2.5 py-2 text-xs font-semibold text-white backdrop-blur-xs transition-all hover:bg-white/25 active:scale-95"
              >
                <Handshake size={14} aria-hidden="true" />
                <span>Settle Up</span>
              </button>
              <Link
                to="/people"
                className="inline-flex min-h-10 items-center justify-center gap-1.5 rounded-xl border border-white/25 bg-white/15 px-2.5 py-2 text-xs font-semibold text-white backdrop-blur-xs transition-all hover:bg-white/25 active:scale-95"
              >
                <Users size={14} aria-hidden="true" />
                <span>People</span>
              </Link>
            </div>
          </div>
        </div>
      )}

      {/* Requirement E: Pending Actions Area */}
      {!isLoading && !hasError && (
        <div className="mb-4 space-y-2.5">
          <div className="flex items-center justify-between">
            <p className="section-title text-muted flex items-center gap-1.5 text-xs font-semibold tracking-wider uppercase">
              <Clock size={14} className="text-[rgb(var(--color-pending))]" />
              Pending Actions
              {totalPendingActions > 0 && (
                <span className="badge-pending ml-1 text-[10px]">{totalPendingActions}</span>
              )}
            </p>
            <Link
              to="/settlements"
              className="text-xs font-medium text-[rgb(var(--color-accent-text))] hover:underline"
            >
              Payments →
            </Link>
          </div>

          {/* Slim status bar when nothing is pending */}
          {totalPendingActions === 0 ? (
            <div className="card flex items-center gap-2 px-3.5 py-2.5">
              <CheckCircle2 size={15} className="flex-shrink-0 text-[rgb(var(--color-positive))]" />
              <p className="text-secondary text-xs font-medium">
                All caught up! No pending approvals or settlements.
              </p>
            </div>
          ) : (
            <div className="space-y-2">
              {/* 1. Expenses awaiting your approval */}
              {awaitingMyApproval.map((item) => (
                <div
                  key={item.id}
                  className="card space-y-2.5 border-l-4 border-l-[rgb(var(--color-pending))] p-3.5"
                >
                  <div className="min-w-0">
                    <span className="badge-pending text-[10px]">Awaiting your approval</span>
                    <p className="text-primary mt-1 truncate text-sm font-semibold">{item.title}</p>
                    <p className="text-muted text-xs">
                      Added by {item.creator_name} • {formatINR(item.amount_paise)}
                    </p>
                  </div>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => void handleQuickApproveExpense(item.id)}
                      disabled={actionLoading === item.id}
                      className="btn-primary min-h-9 flex-1 py-1.5 text-xs"
                      aria-label={`Approve ${item.title}`}
                    >
                      {actionLoading === item.id ? (
                        <Spinner size={14} />
                      ) : (
                        <Check size={14} aria-hidden="true" />
                      )}{' '}
                      Approve
                    </button>
                    <Link
                      to={`/expenses/${item.id}`}
                      className="btn-secondary min-h-9 flex-shrink-0 px-3 py-1.5 text-xs"
                      aria-label={`Review ${item.title}`}
                    >
                      Review →
                    </Link>
                  </div>
                </div>
              ))}

              {/* 2. Settlements awaiting your confirmation (recipient) */}
              {pendingSettlements
                .filter((s) => s.type === 'incoming')
                .map((s) => (
                  <div
                    key={s.id}
                    className="card space-y-2.5 border-l-4 border-l-[rgb(var(--color-accent))] p-3.5"
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0 flex-1">
                        <span className="badge-pending text-[10px]">Payment reported</span>
                        <p className="text-primary mt-1 text-sm font-semibold">
                          {s.payer_name} reported paying you {formatINR(s.amount_paise)}
                        </p>
                        <p className="text-muted text-[11px]">
                          Confirm receipt to update your ledger balance.
                        </p>
                      </div>
                    </div>
                    <div className="flex gap-2">
                      <button
                        onClick={() => void handleQuickSettlementResponse(s.id, 'confirm')}
                        disabled={actionLoading === s.id}
                        className="btn-primary flex-1 py-1.5 text-xs"
                      >
                        {actionLoading === s.id ? <Spinner size={14} /> : <Check size={14} />}{' '}
                        Confirm Receipt
                      </button>
                      <button
                        onClick={() => void handleQuickSettlementResponse(s.id, 'reject')}
                        disabled={actionLoading === s.id}
                        className="btn-secondary flex-1 py-1.5 text-xs text-[rgb(var(--color-negative))]"
                      >
                        {actionLoading === s.id ? <Spinner size={14} /> : <X size={14} />} Not
                        Received
                      </button>
                    </div>
                  </div>
                ))}

              {/* 3. Disputed expenses needing attention */}
              {disputedExpenses.map((item) => (
                <div
                  key={item.id}
                  className="card flex items-center justify-between gap-3 border-l-4 border-l-[rgb(var(--color-negative))] p-3.5"
                >
                  <div className="min-w-0 flex-1">
                    <span className="badge-negative inline-flex items-center gap-1 text-[10px]">
                      <AlertTriangle size={11} /> Disputed
                    </span>
                    <p className="text-primary mt-1 truncate text-sm font-semibold">{item.title}</p>
                    <p className="text-muted text-xs">
                      {item.dispute_category
                        ? `Issue: ${item.dispute_category}`
                        : 'Participant requested changes'}
                    </p>
                  </div>
                  <Link
                    to={`/expenses/${item.id}`}
                    className="btn-secondary flex-shrink-0 py-1.5 text-xs text-[rgb(var(--color-negative))]"
                    aria-label={`Resolve dispute for ${item.title}`}
                  >
                    Resolve →
                  </Link>
                </div>
              ))}

              {/* 4. Expenses you submitted awaiting others */}
              {submittedAwaiting.map((item) => (
                <div key={item.id} className="card flex items-center justify-between gap-3 p-3.5">
                  <div className="min-w-0 flex-1">
                    <span className="badge-neutral text-[10px]">Awaiting participants</span>
                    <p className="text-primary mt-1 truncate text-sm font-medium">{item.title}</p>
                    <p className="text-muted text-xs">
                      {item.approved_count} of {item.total_participants} approved •{' '}
                      {formatINR(item.amount_paise)}
                    </p>
                  </div>
                  <Link
                    to={`/expenses/${item.id}`}
                    className="btn-ghost text-muted flex-shrink-0 text-xs"
                    aria-label={`View status for ${item.title}`}
                  >
                    Status →
                  </Link>
                </div>
              ))}

              {/* 5. Settlements you reported awaiting friend confirmation */}
              {pendingSettlements
                .filter((s) => s.type === 'outgoing')
                .map((s) => (
                  <div key={s.id} className="card flex items-center justify-between gap-3 p-3.5">
                    <div className="min-w-0 flex-1">
                      <span className="badge-neutral text-[10px]">Payment sent</span>
                      <p className="text-primary mt-1 truncate text-sm font-medium">
                        {formatINR(s.amount_paise)} to {s.recipient_name}
                      </p>
                      <p className="text-muted text-xs">Awaiting their confirmation</p>
                    </div>
                    <Link
                      to="/settlements"
                      className="btn-ghost text-muted flex-shrink-0 text-xs"
                      aria-label="View settlement in settlements page"
                    >
                      View →
                    </Link>
                  </div>
                ))}
            </div>
          )}
        </div>
      )}

      {/* Settled up summary for empty state placeholder */}
      {isLoading && (
        <div className="card mb-4" aria-label="Loading balance">
          <div className="py-2 text-center">
            <div className="skeleton mx-auto mb-2 h-10 w-36" aria-hidden="true" />
            <div className="skeleton mx-auto h-4 w-48" aria-hidden="true" />
          </div>
        </div>
      )}

      {/* Home Workspace Switcher (Balances · Groups · Recent) */}
      {!isLoading && !hasError && !isEmpty && (
        <div className="space-y-3">
          <div
            className="segmented grid-cols-3"
            role="tablist"
            aria-label="Home workspace view switcher"
          >
            <button
              type="button"
              role="tab"
              aria-selected={hubTab === 'balances'}
              onClick={() => setHubTab('balances')}
              className={`segmented-item ${
                hubTab === 'balances' ? 'segmented-item-active' : 'text-secondary'
              }`}
            >
              Balances
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={hubTab === 'groups'}
              onClick={() => setHubTab('groups')}
              className={`segmented-item ${
                hubTab === 'groups' ? 'segmented-item-active' : 'text-secondary'
              }`}
            >
              Groups
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={hubTab === 'recent'}
              onClick={() => setHubTab('recent')}
              className={`segmented-item ${
                hubTab === 'recent' ? 'segmented-item-active' : 'text-secondary'
              }`}
            >
              Recent
            </button>
          </div>

          {hubTab === 'balances' && (
            <div className="space-y-4">
              {(data?.youOwe.length ?? 0) > 0 && (data?.owedToYou.length ?? 0) > 0 && (
                <div className="flex gap-1.5">
                  {(
                    [
                      { id: 'all', label: 'All' },
                      { id: 'pay', label: `To pay (${data!.youOwe.length})` },
                      { id: 'receive', label: `To receive (${data!.owedToYou.length})` },
                    ] as const
                  ).map((chip) => (
                    <button
                      key={chip.id}
                      type="button"
                      onClick={() => setBalanceFilter(chip.id)}
                      className={`chip cursor-pointer text-[11px] ${
                        balanceFilter === chip.id
                          ? 'border-[rgb(var(--color-accent-bright))] bg-[rgb(var(--color-accent-bright)/0.2)] text-[rgb(var(--color-accent-text))]'
                          : ''
                      }`}
                    >
                      {chip.label}
                    </button>
                  ))}
                </div>
              )}

              {/* Who you need to pay */}
              {balanceFilter !== 'receive' && (data?.youOwe.length ?? 0) > 0 && (
                <div>
                  <div className="mb-2 flex items-center justify-between gap-2">
                    <p className="section-title flex items-center gap-1.5">
                      <ArrowUpRight
                        size={14}
                        className="text-[rgb(var(--color-negative))]"
                        aria-hidden="true"
                      />
                      People to pay
                    </p>
                    {data!.youOwe.length > 5 && (
                      <button
                        type="button"
                        onClick={() => setShowAllYouOwe((prev) => !prev)}
                        className="text-xs font-medium text-[rgb(var(--color-accent-text))] hover:underline"
                      >
                        {showAllYouOwe ? 'Show less' : `Show all (${data!.youOwe.length})`}
                      </button>
                    )}
                  </div>
                  <div className="card overflow-hidden p-0" role="list">
                    {visibleYouOwe.map((b) => (
                      <div key={b.userId} className="list-item gap-2" role="listitem">
                        <button
                          type="button"
                          onClick={() => openPersonDrawer(b)}
                          className="flex min-w-0 flex-1 items-center gap-3 text-left"
                          aria-label={`You need to pay ${b.profile.display_name} ${formatINR(Math.abs(b.netPaise))}`}
                        >
                          <Avatar
                            src={b.profile.avatar_url}
                            name={b.profile.display_name}
                            size={36}
                          />
                          <div className="min-w-0 flex-1">
                            <p className="text-primary truncate text-sm font-medium">
                              {b.profile.display_name}
                            </p>
                            <p className="text-muted text-xs">You need to pay</p>
                          </div>
                          <p className="flex-shrink-0 text-sm font-semibold text-[rgb(var(--color-negative))] tabular-nums">
                            {formatINR(Math.abs(b.netPaise))}
                          </p>
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            setSettleTargetId(b.userId);
                            setSettleOpen(true);
                          }}
                          className="chip min-h-8 flex-shrink-0 cursor-pointer border-[rgb(var(--color-accent-bright)/0.45)] bg-[rgb(var(--color-accent-bright)/0.16)] px-2.5 py-1 text-xs font-semibold text-[rgb(var(--color-accent-text))] hover:bg-[rgb(var(--color-accent-bright)/0.25)]"
                          aria-label={`Settle ${formatINR(Math.abs(b.netPaise))} with ${b.profile.display_name}`}
                        >
                          Settle
                        </button>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {/* People who need to pay you */}
              {balanceFilter !== 'pay' && (data?.owedToYou.length ?? 0) > 0 && (
                <div>
                  <div className="mb-2 flex items-center justify-between gap-2">
                    <p className="section-title flex items-center gap-1.5">
                      <ArrowDownLeft
                        size={14}
                        className="text-[rgb(var(--color-positive))]"
                        aria-hidden="true"
                      />
                      People who need to pay you
                    </p>
                    {data!.owedToYou.length > 5 && (
                      <button
                        type="button"
                        onClick={() => setShowAllOwedToYou((prev) => !prev)}
                        className="text-xs font-medium text-[rgb(var(--color-accent-text))] hover:underline"
                      >
                        {showAllOwedToYou ? 'Show less' : `Show all (${data!.owedToYou.length})`}
                      </button>
                    )}
                  </div>
                  <div className="card overflow-hidden p-0" role="list">
                    {visibleOwedToYou.map((b) => (
                      <button
                        key={b.userId}
                        type="button"
                        onClick={() => openPersonDrawer(b)}
                        className="list-item w-full text-left"
                        role="listitem"
                        aria-label={`${b.profile.display_name} needs to pay you ${formatINR(b.netPaise)}`}
                      >
                        <Avatar
                          src={b.profile.avatar_url}
                          name={b.profile.display_name}
                          size={36}
                        />
                        <div className="min-w-0 flex-1">
                          <p className="text-primary truncate text-sm font-medium">
                            {b.profile.display_name}
                          </p>
                          <p className="text-muted text-xs">Needs to pay you</p>
                        </div>
                        <div className="text-right">
                          <p className="text-sm font-semibold text-[rgb(var(--color-positive))] tabular-nums">
                            {formatINR(b.netPaise)}
                          </p>
                        </div>
                        <ChevronRight
                          size={16}
                          className="text-muted flex-shrink-0"
                          aria-hidden="true"
                        />
                      </button>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}

          {hubTab === 'groups' && (
            <div>
              {homeGroupsLoading ? (
                <div className="flex justify-center py-6">
                  <Spinner size={22} />
                </div>
              ) : !homeGroups || homeGroups.length === 0 ? (
                <div className="card py-6 text-center">
                  <p className="text-secondary text-sm font-medium">No active groups yet</p>
                  <button
                    type="button"
                    onClick={() => navigate('/groups/new')}
                    className="btn-secondary mt-3 min-h-9 px-3.5 py-1.5 text-xs"
                  >
                    <Plus size={14} /> Create group
                  </button>
                </div>
              ) : (
                <div className="card overflow-hidden p-0" role="list">
                  {homeGroups.map(({ group }) => (
                    <div key={group.id} className="list-item gap-2" role="listitem">
                      <button
                        type="button"
                        onClick={() => openGroupDrawer(group)}
                        className="flex min-w-0 flex-1 items-center gap-3 text-left"
                      >
                        <span className="flex h-9 w-9 flex-shrink-0 items-center justify-center rounded-xl border border-[var(--surface-glass-border)] bg-[var(--surface-control)]">
                          <Layers
                            size={16}
                            className="text-[rgb(var(--color-accent-text))]"
                            aria-hidden="true"
                          />
                        </span>
                        <div className="min-w-0 flex-1">
                          <p className="text-primary truncate text-sm font-medium">{group.name}</p>
                          <p className="text-muted truncate text-xs">
                            {group.description || group.type}
                          </p>
                        </div>
                      </button>
                      <button
                        type="button"
                        onClick={() =>
                          window.dispatchEvent(
                            new CustomEvent('fs:open-quick-split', {
                              detail: { groupId: group.id },
                            })
                          )
                        }
                        className="chip min-h-8 flex-shrink-0 cursor-pointer text-[11px] font-semibold text-[rgb(var(--color-accent-text))]"
                      >
                        <Plus size={12} /> Split
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {hubTab === 'recent' && (
            <div>
              {homeRecentLoading ? (
                <div className="flex justify-center py-6">
                  <Spinner size={22} />
                </div>
              ) : !homeRecent || homeRecent.length === 0 ? (
                <div className="card py-6 text-center">
                  <p className="text-secondary text-sm font-medium">No recent transactions yet</p>
                </div>
              ) : (
                <div className="card overflow-hidden p-0" role="list">
                  {homeRecent.map((exp) => (
                    <Link
                      key={exp.id}
                      to={`/expenses/${exp.id}`}
                      className="list-item"
                      role="listitem"
                    >
                      <span className="flex h-9 w-9 flex-shrink-0 items-center justify-center rounded-xl border border-[var(--surface-glass-border)] bg-[var(--surface-control)]">
                        <Receipt
                          size={15}
                          className="text-[rgb(var(--color-accent-text))]"
                          aria-hidden="true"
                        />
                      </span>
                      <div className="min-w-0 flex-1">
                        <p className="text-primary truncate text-sm font-medium">{exp.title}</p>
                        <p className="text-muted text-xs">
                          {format(
                            parseLocalDate(exp.expense_date) ?? new Date(exp.expense_date),
                            'MMM d'
                          )}
                        </p>
                      </div>
                      <p className="text-primary flex-shrink-0 text-sm font-semibold tabular-nums">
                        {formatINR(exp.amount_paise)}
                      </p>
                      <ChevronRight
                        size={16}
                        className="text-muted flex-shrink-0"
                        aria-hidden="true"
                      />
                    </Link>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {/* Empty / Welcome state */}
      {!isLoading && isEmpty && !hasError && (
        <div className="space-y-4">
          {/* Hero welcome card */}
          <div className="balance-hero" aria-label="Welcome to Fall Split">
            <div className="relative">
              <span className="mb-2 inline-flex items-center rounded-full bg-white/15 px-2.5 py-0.5 text-[11px] font-semibold tracking-wide text-white/90">
                Welcome to Fall Split
              </span>
              <h2 className="mb-2 text-2xl leading-tight font-black tracking-tight text-white">
                Split bills fairly,
                <br />
                settle up fast.
              </h2>
              <p className="mb-5 max-w-xs text-sm text-white/80">
                Add friends, record shared expenses, and track who owes what — all in one place.
              </p>
              <div className="flex flex-wrap gap-2.5">
                <Link
                  to="/people"
                  className="inline-flex items-center gap-1.5 rounded-xl bg-white px-4 py-2.5 text-sm font-semibold text-[#7c2d12] shadow-xs transition-all hover:opacity-95 active:scale-95"
                >
                  <Users size={15} />
                  Add a friend
                </Link>
                <button
                  onClick={() => window.dispatchEvent(new CustomEvent('fs:open-quick-split'))}
                  className="inline-flex items-center gap-1.5 rounded-xl border border-white/25 bg-white/15 px-4 py-2.5 text-sm font-semibold text-white backdrop-blur-xs transition-all hover:bg-white/25 active:scale-95"
                >
                  <Plus size={15} />
                  Quick split
                </button>
              </div>
            </div>
          </div>

          {/* Interactive quick start */}
          <div className="card">
            <p className="section-title mb-3">Quick start</p>
            <div className="space-y-3">
              {(
                [
                  {
                    step: '1',
                    icon: '\u{1F44B}',
                    title: 'Add friends or scan QR',
                    desc: 'Connect via invite link or search by username.',
                    to: '/people' as const,
                    action: null,
                  },
                  {
                    step: '2',
                    icon: '\u{1F9FE}',
                    title: 'Quick split a bill',
                    desc: 'Equal, exact %, itemized with GST/tip, or recurring.',
                    to: null,
                    action: () => window.dispatchEvent(new CustomEvent('fs:open-quick-split')),
                  },
                  {
                    step: '3',
                    icon: '\u{1F4B3}',
                    title: 'Save your UPI ID',
                    desc: 'Friends can pay you in 1 tap with QR.',
                    to: '/profile' as const,
                    action: null,
                  },
                ] as const
              ).map(({ step, icon, title, desc, to, action }) => (
                <div key={step} className="flex items-start gap-3">
                  <div
                    className="flex h-8 w-8 flex-shrink-0 items-center justify-center rounded-full bg-[rgb(var(--color-accent-bright)/0.14)] text-sm"
                    aria-hidden="true"
                  >
                    {icon}
                  </div>
                  <div className="min-w-0 flex-1">
                    <p className="text-primary text-sm font-semibold">{title}</p>
                    <p className="text-muted text-xs">{desc}</p>
                  </div>
                  {to ? (
                    <Link
                      to={to}
                      className="flex-shrink-0 text-xs font-medium text-[rgb(var(--color-accent-text))]"
                      aria-label={`Go to ${title}`}
                    >
                      Start &rarr;
                    </Link>
                  ) : action ? (
                    <button
                      type="button"
                      onClick={action}
                      className="flex-shrink-0 text-xs font-medium text-[rgb(var(--color-accent-text))]"
                    >
                      Try &rarr;
                    </button>
                  ) : null}
                </div>
              ))}
            </div>
          </div>

          {/* Quick action tiles */}
          <div className="grid grid-cols-2 gap-3">
            <Link
              to="/groups/new"
              className="card-interactive flex flex-col items-center gap-2 py-5 text-center"
            >
              <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-[rgb(var(--color-accent-bright)/0.14)]">
                <Layers
                  size={20}
                  className="text-[rgb(var(--color-accent-text))]"
                  aria-hidden="true"
                />
              </div>
              <div>
                <p className="text-primary text-sm font-semibold">Create group</p>
                <p className="text-muted text-xs">Trip, flat, event</p>
              </div>
            </Link>
            <Link
              to="/activity"
              className="card-interactive flex flex-col items-center gap-2 py-5 text-center"
            >
              <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-[rgb(var(--color-accent-bright)/0.14)]">
                <Activity
                  size={20}
                  className="text-[rgb(var(--color-accent-text))]"
                  aria-hidden="true"
                />
              </div>
              <div>
                <p className="text-primary text-sm font-semibold">Activity</p>
                <p className="text-muted text-xs">See what&apos;s happening</p>
              </div>
            </Link>
          </div>
        </div>
      )}
      {/* Loading state list skeleton */}
      {isLoading && (
        <div className="space-y-3" aria-busy="true" aria-label="Loading balances">
          {[1, 2, 3].map((i) => (
            <div key={i} className="card flex items-center gap-3">
              <div className="skeleton h-9 w-9 flex-shrink-0 rounded-full" />
              <div className="flex-1 space-y-1.5">
                <div className="skeleton h-4 w-32" />
                <div className="skeleton h-3 w-20" />
              </div>
              <div className="skeleton h-5 w-16" />
            </div>
          ))}
        </div>
      )}

      {/* Last synced indicator */}
      {lastRefreshed && !isLoading && (
        <p className="text-muted mt-4 text-center text-xs">
          Updated{' '}
          {lastRefreshed.toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' })}
        </p>
      )}

      {/* Quick Settle Drawer */}
      {settleOpen && (
        <Suspense
          fallback={
            <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/45">
              <Spinner size={28} />
            </div>
          }
        >
          <QuickSettleModal
            candidates={settleCandidates}
            initialFriendId={settleTargetId ?? undefined}
            onClose={() => setSettleOpen(false)}
            onSettled={() => void loadHomeData(true)}
          />
        </Suspense>
      )}

      {/* Interactive Person Quick Drawer */}
      {selectedPerson && (
        <SheetDialog
          title={selectedPerson.profile.display_name}
          onClose={() => setSelectedPerson(null)}
        >
          <div className="space-y-4 p-5">
            <div className="flex items-start justify-between gap-3">
              <div className="flex min-w-0 items-center gap-3">
                <Avatar
                  src={selectedPerson.profile.avatar_url}
                  name={selectedPerson.profile.display_name}
                  size={44}
                />
                <div className="min-w-0">
                  <h2 className="text-primary truncate text-base font-bold">
                    {selectedPerson.profile.display_name}
                  </h2>
                  <p className="text-muted truncate text-xs">@{selectedPerson.profile.username}</p>
                </div>
              </div>
              <div className="flex items-center gap-1.5">
                <Link
                  to={`/friends/${selectedPerson.userId}`}
                  onClick={() => setSelectedPerson(null)}
                  className="chip text-[11px] font-semibold text-[rgb(var(--color-accent-text))]"
                >
                  Full history →
                </Link>
                <button
                  type="button"
                  onClick={() => setSelectedPerson(null)}
                  className="btn-ghost min-h-9 rounded-full p-1.5"
                  aria-label="Close friend quick actions"
                >
                  <X size={18} />
                </button>
              </div>
            </div>

            <div className="rounded-2xl border border-[var(--surface-glass-border)] bg-[var(--surface-control)] p-3.5 text-center">
              <p className="text-muted text-[11px] font-medium uppercase">Current Net Balance</p>
              <p
                className={`mt-1 text-2xl font-extrabold tabular-nums ${
                  selectedPerson.netPaise < 0
                    ? 'text-[rgb(var(--color-negative))]'
                    : 'text-[rgb(var(--color-positive))]'
                }`}
              >
                {selectedPerson.netPaise < 0
                  ? `You owe ${formatINR(Math.abs(selectedPerson.netPaise))}`
                  : `Owes you ${formatINR(selectedPerson.netPaise)}`}
              </p>
            </div>

            <div className="space-y-2">
              <p className="section-title">Recent shared bills</p>
              {personRecentLoading ? (
                <div className="flex justify-center py-3">
                  <Spinner size={18} />
                </div>
              ) : personRecent.length === 0 ? (
                <p className="text-muted text-xs">No recent itemized bills loaded.</p>
              ) : (
                <div className="card overflow-hidden p-0">
                  {personRecent.map((item) => (
                    <Link
                      key={item.id}
                      to={`/expenses/${item.id}`}
                      onClick={() => setSelectedPerson(null)}
                      className="list-item py-2.5"
                    >
                      <span className="text-primary min-w-0 flex-1 truncate text-xs font-medium">
                        {item.title}
                      </span>
                      <span className="text-secondary text-xs font-semibold tabular-nums">
                        {formatINR(item.amount_paise)}
                      </span>
                    </Link>
                  ))}
                </div>
              )}
            </div>

            {nudgeStatus && (
              <p className="text-center text-xs font-medium text-[rgb(var(--color-positive))]">
                {nudgeStatus}
              </p>
            )}

            <div className="flex gap-2">
              <button
                type="button"
                onClick={() => {
                  const fId = selectedPerson.userId;
                  setSelectedPerson(null);
                  window.dispatchEvent(
                    new CustomEvent('fs:open-quick-split', { detail: { friendId: fId } })
                  );
                }}
                className="btn-secondary flex-1 text-xs"
              >
                <Plus size={14} /> Split with them
              </button>
              {selectedPerson.netPaise < 0 ? (
                <button
                  type="button"
                  onClick={() => {
                    const fId = selectedPerson.userId;
                    setSelectedPerson(null);
                    setSettleTargetId(fId);
                    setSettleOpen(true);
                  }}
                  className="btn-primary flex-1 text-xs"
                >
                  <Handshake size={14} /> Settle UPI
                </button>
              ) : (
                <button
                  type="button"
                  disabled={nudgeBusy}
                  onClick={() => void handleSendNudge(selectedPerson.userId)}
                  className="btn-primary flex-1 text-xs"
                >
                  <Bell size={14} /> {nudgeBusy ? 'Sending…' : 'Send Nudge'}
                </button>
              )}
            </div>
          </div>
        </SheetDialog>
      )}

      {/* Interactive Group Quick Drawer */}
      {selectedGroup && (
        <SheetDialog title={selectedGroup.name} onClose={() => setSelectedGroup(null)}>
          <div className="space-y-4 p-5">
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0">
                <h2 className="text-primary truncate text-base font-bold">{selectedGroup.name}</h2>
                {selectedGroup.description && (
                  <p className="text-muted truncate text-xs">{selectedGroup.description}</p>
                )}
              </div>
              <div className="flex items-center gap-1.5">
                <Link
                  to={`/groups/${selectedGroup.id}`}
                  onClick={() => setSelectedGroup(null)}
                  className="chip text-[11px] font-semibold text-[rgb(var(--color-accent-text))]"
                >
                  Open group →
                </Link>
                <button
                  type="button"
                  onClick={() => setSelectedGroup(null)}
                  className="btn-ghost min-h-9 rounded-full p-1.5"
                  aria-label="Close group quick drawer"
                >
                  <X size={18} />
                </button>
              </div>
            </div>

            {groupBalancesLoading ? (
              <div className="flex justify-center py-4">
                <Spinner size={20} />
              </div>
            ) : groupBalances.length === 0 ? (
              <div className="rounded-2xl border border-[var(--surface-glass-border)] bg-[var(--surface-control)] p-4 text-center">
                <p className="text-secondary text-xs">Everyone in this group is settled up!</p>
              </div>
            ) : (
              <div className="card overflow-hidden p-0">
                {groupBalances.map((gb) => (
                  <div key={gb.other_user_id} className="list-item py-2.5">
                    <Avatar src={gb.avatar_url} name={gb.display_name} size={30} />
                    <span className="text-primary min-w-0 flex-1 truncate text-xs font-medium">
                      {gb.display_name}
                    </span>
                    <span
                      className={`text-xs font-semibold tabular-nums ${
                        gb.net_paise < 0
                          ? 'text-[rgb(var(--color-negative))]'
                          : 'text-[rgb(var(--color-positive))]'
                      }`}
                    >
                      {gb.net_paise < 0
                        ? `You owe ${formatINR(Math.abs(gb.net_paise))}`
                        : `Owes you ${formatINR(gb.net_paise)}`}
                    </span>
                  </div>
                ))}
              </div>
            )}

            <div className="flex gap-2">
              <Link
                to={`/groups/${selectedGroup.id}`}
                onClick={() => setSelectedGroup(null)}
                className="btn-secondary flex-1 text-xs"
              >
                View details
              </Link>
              <button
                type="button"
                onClick={() => {
                  const gId = selectedGroup.id;
                  setSelectedGroup(null);
                  window.dispatchEvent(
                    new CustomEvent('fs:open-quick-split', { detail: { groupId: gId } })
                  );
                }}
                className="btn-primary flex-1 text-xs"
              >
                <Plus size={14} /> Add group bill
              </button>
            </div>
          </div>
        </SheetDialog>
      )}
    </div>
  );
}
