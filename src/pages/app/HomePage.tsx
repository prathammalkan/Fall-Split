import { useEffect, useState, useCallback } from 'react';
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
} from 'lucide-react';
import { useAuth } from '../../context/AuthContext';
import { readCache, writeCache, invalidateLedgerCaches, CacheKey } from '../../lib/pageCache';
import { supabase, db } from '../../lib/supabase';
import { formatINR } from '../../lib/formatINR';
import { syncAppBadge } from '../../lib/pushNotifications';
import { toSafeErrorMessage } from '../../lib/errorMessages';
import { Avatar } from '../../components/ui/Avatar';
import { Spinner } from '../../components/ui/Spinner';
import { LogoFull } from '../../components/brand/Logo';
import { PwaInstallCard } from '../../components/ui/PwaInstallCard';
import type { Profile } from '../../types';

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
    const handlePush = () => {
      void loadHomeData(true);
    };
    window.addEventListener('fs:push-received', handlePush);
    return () => window.removeEventListener('fs:push-received', handlePush);
  }, [loadHomeData]);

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

  return (
    <div className="page-content pb-[calc(9.5rem+env(safe-area-inset-bottom))]">
      {/* Header */}
      <header className="mb-5 flex items-center justify-between gap-2">
        <LogoFull />
        <div className="flex items-center gap-1 rounded-full border border-[rgb(var(--color-border))] bg-[rgb(var(--color-bg-secondary))] p-1 shadow-xs">
          <Link
            to="/settlements"
            className="btn-ghost min-h-9 rounded-full px-2.5 py-1.5"
            aria-label="Paid, received, and pending payments"
            title="Payments"
          >
            <Handshake size={18} />
          </Link>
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
                className="absolute top-1 right-1 flex h-4 min-w-4 items-center justify-center rounded-full bg-[rgb(var(--color-accent))] px-1 text-[10px] font-bold text-white ring-2 ring-[rgb(var(--color-bg-secondary))]"
                aria-hidden="true"
              >
                {unreadCount > 9 ? '9+' : unreadCount}
              </span>
            )}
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
          </div>
        </div>
      )}

      {/* Quick actions shortcut bar */}
      {!isLoading && !hasError && !isEmpty && (
        <div className="mb-6 grid grid-cols-4 gap-2">
          <button
            type="button"
            onClick={() => navigate('/expenses/new')}
            className="card-interactive flex flex-col items-center gap-1.5 px-2 py-3 text-center"
          >
            <span className="flex h-8 w-8 items-center justify-center rounded-xl bg-[rgb(var(--color-accent)/0.14)] text-[rgb(var(--color-accent-text))]">
              <Plus size={16} aria-hidden="true" />
            </span>
            <span className="text-primary text-[11px] font-semibold">Add bill</span>
          </button>
          <Link
            to="/settlements"
            className="card-interactive flex flex-col items-center gap-1.5 px-2 py-3 text-center"
          >
            <span className="flex h-8 w-8 items-center justify-center rounded-xl bg-[rgb(var(--color-positive)/0.14)] text-[rgb(var(--color-positive))]">
              <Handshake size={16} aria-hidden="true" />
            </span>
            <span className="text-primary text-[11px] font-semibold">Settle</span>
          </Link>
          <Link
            to="/groups"
            className="card-interactive flex flex-col items-center gap-1.5 px-2 py-3 text-center"
          >
            <span className="text-primary flex h-8 w-8 items-center justify-center rounded-xl border border-[var(--surface-glass-border)] bg-[var(--surface-control)]">
              <Layers size={16} aria-hidden="true" />
            </span>
            <span className="text-primary text-[11px] font-semibold">Groups</span>
          </Link>
          <Link
            to="/activity"
            className="card-interactive flex flex-col items-center gap-1.5 px-2 py-3 text-center"
          >
            <span className="text-primary flex h-8 w-8 items-center justify-center rounded-xl border border-[var(--surface-glass-border)] bg-[var(--surface-control)]">
              <Activity size={16} aria-hidden="true" />
            </span>
            <span className="text-primary text-[11px] font-semibold">Activity</span>
          </Link>
        </div>
      )}

      {/* Requirement E: Pending Actions Area */}
      {!isLoading && !hasError && (
        <div className="mb-6 space-y-3">
          <div className="flex items-center justify-between">
            <p className="section-title text-muted flex items-center gap-1.5 text-xs font-semibold tracking-wider uppercase">
              <Clock size={14} className="text-[rgb(var(--color-pending))]" />
              Pending Actions
              {totalPendingActions > 0 && (
                <span className="badge-pending ml-1 text-[10px]">{totalPendingActions}</span>
              )}
            </p>
          </div>

          {/* Empty state: nothing pending */}
          {totalPendingActions === 0 ? (
            <div className="card py-3">
              <div className="flex items-center gap-2">
                <CheckCircle2
                  size={16}
                  className="flex-shrink-0 text-[rgb(var(--color-positive))]"
                />
                <p className="text-secondary text-xs font-medium">
                  All caught up! No pending approvals or settlements.
                </p>
              </div>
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

      {/* Who you need to pay */}
      {!isLoading && (data?.youOwe.length ?? 0) > 0 && (
        <div className="mb-4">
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
                className="text-xs font-medium text-[rgb(var(--color-accent))] hover:underline"
              >
                {showAllYouOwe ? 'Show less' : `Show all (${data!.youOwe.length})`}
              </button>
            )}
          </div>
          <div className="card overflow-hidden p-0" role="list">
            {visibleYouOwe.map((b) => {
              const amountParam = (Math.abs(b.netPaise) / 100).toFixed(2);
              return (
                <div key={b.userId} className="list-item gap-2" role="listitem">
                  <Link
                    to={`/friends/${b.userId}`}
                    className="flex min-w-0 flex-1 items-center gap-3"
                    aria-label={`You need to pay ${b.profile.display_name} ${formatINR(Math.abs(b.netPaise))}`}
                  >
                    <Avatar src={b.profile.avatar_url} name={b.profile.display_name} size={36} />
                    <div className="min-w-0 flex-1">
                      <p className="text-primary truncate text-sm font-medium">
                        {b.profile.display_name}
                      </p>
                      <p className="text-muted text-xs">You need to pay</p>
                    </div>
                    <p className="flex-shrink-0 text-sm font-semibold text-[rgb(var(--color-negative))] tabular-nums">
                      {formatINR(Math.abs(b.netPaise))}
                    </p>
                  </Link>
                  <Link
                    to={`/friends/${b.userId}?settle=1&amount=${amountParam}`}
                    className="chip min-h-8 flex-shrink-0 border-[rgb(var(--color-accent)/0.35)] bg-[rgb(var(--color-accent)/0.1)] px-2.5 py-1 text-xs font-semibold text-[rgb(var(--color-accent))] hover:bg-[rgb(var(--color-accent)/0.18)]"
                    aria-label={`Settle ${formatINR(Math.abs(b.netPaise))} with ${b.profile.display_name}`}
                  >
                    Settle
                  </Link>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* People who need to pay you */}
      {!isLoading && (data?.owedToYou.length ?? 0) > 0 && (
        <div className="mb-4">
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
                className="text-xs font-medium text-[rgb(var(--color-accent))] hover:underline"
              >
                {showAllOwedToYou ? 'Show less' : `Show all (${data!.owedToYou.length})`}
              </button>
            )}
          </div>
          <div className="card overflow-hidden p-0" role="list">
            {visibleOwedToYou.map((b) => (
              <Link
                key={b.userId}
                to={`/friends/${b.userId}`}
                className="list-item"
                role="listitem"
                aria-label={`${b.profile.display_name} needs to pay you ${formatINR(b.netPaise)}`}
              >
                <Avatar src={b.profile.avatar_url} name={b.profile.display_name} size={36} />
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
                  <p className="text-muted text-xs">Review →</p>
                </div>
                <ChevronRight size={16} className="text-muted flex-shrink-0" aria-hidden="true" />
              </Link>
            ))}
          </div>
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
                  to="/friends"
                  className="inline-flex items-center gap-1.5 rounded-xl bg-white px-4 py-2.5 text-sm font-semibold text-[#7c2d12] shadow-xs transition-all hover:opacity-95 active:scale-95"
                >
                  <Users size={15} />
                  Add a friend
                </Link>
                <button
                  onClick={() => navigate('/expenses/new')}
                  className="inline-flex items-center gap-1.5 rounded-xl border border-white/25 bg-white/15 px-4 py-2.5 text-sm font-semibold text-white backdrop-blur-xs transition-all hover:bg-white/25 active:scale-95"
                >
                  <Plus size={15} />
                  Add expense
                </button>
              </div>
            </div>
          </div>

          {/* How it works */}
          <div className="card">
            <p className="section-title mb-3">How it works</p>
            <div className="space-y-3">
              {(
                [
                  {
                    step: '1',
                    icon: '\u{1F44B}',
                    title: 'Add friends',
                    desc: 'Connect via invite link or search by username.',
                    to: '/friends' as const,
                  },
                  {
                    step: '2',
                    icon: '\u{1F9FE}',
                    title: 'Record an expense',
                    desc: 'Split equally, by amount, percentage, or itemise.',
                    to: '/expenses/new' as const,
                  },
                  {
                    step: '3',
                    icon: '\u2705',
                    title: 'Everyone approves',
                    desc: 'Participants confirm the split before it counts.',
                    to: null,
                  },
                  {
                    step: '4',
                    icon: '\u{1F91D}',
                    title: 'Settle up',
                    desc: 'Mark payments and confirm receipt to clear balances.',
                    to: '/settlements' as const,
                  },
                ] as const
              ).map(({ step, icon, title, desc, to }) => (
                <div key={step} className="flex items-start gap-3">
                  <div
                    className="flex h-8 w-8 flex-shrink-0 items-center justify-center rounded-full bg-[rgb(var(--color-accent)/0.12)] text-sm"
                    aria-hidden="true"
                  >
                    {icon}
                  </div>
                  <div className="min-w-0 flex-1">
                    <p className="text-primary text-sm font-semibold">{title}</p>
                    <p className="text-muted text-xs">{desc}</p>
                  </div>
                  {to && (
                    <Link
                      to={to}
                      className="flex-shrink-0 text-xs font-medium text-[rgb(var(--color-accent-text))]"
                      aria-label={`Go to ${title}`}
                    >
                      Start &rarr;
                    </Link>
                  )}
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

      {/* Add expense FAB */}
      <button
        onClick={() => navigate('/expenses/new')}
        className="btn-primary btn-fab fixed right-4 bottom-[calc(74px+env(safe-area-inset-bottom))] z-30 rounded-full px-5 py-3"
        aria-label="Add expense"
      >
        <Plus size={20} aria-hidden="true" /> Add expense
      </button>
    </div>
  );
}
