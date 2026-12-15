import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import {
  BellRing,
  Check,
  CheckCircle2,
  Copy,
  Download,
  Plus,
  Receipt,
  RefreshCw,
  Search,
  UserMinus,
} from 'lucide-react';
import { useAuth } from '../auth/AuthContext';
import { PageHeader } from '../../app/PageHeader';
import { ROUTES } from '../../app/routes';
import { Avatar } from '../../components/ui/Avatar';
import { EmptyState } from '../../components/ui/EmptyState';
import { ErrorMessage } from '../../components/ui/ErrorMessage';
import { SheetDialog } from '../../components/ui/SheetDialog';
import { Spinner } from '../../components/ui/Spinner';
import { copyTextToClipboard } from '../../lib/clipboard';
import { buildCsvDocument } from '../../lib/csv';
import { formatDate } from '../../lib/date';
import { isValidUpiId, toSafeErrorMessage } from '../../lib/errorMessages';
import { formatINR, parseINR } from '../../lib/formatINR';
import {
  CacheKey,
  STALE_TTL_MS,
  invalidateCache,
  invalidateLedgerCaches,
  markLedgerCachesStale,
  readCache,
  writeCache,
} from '../../lib/pageCache';
import {
  computeOfflineBalanceDeltas,
  enqueueOfflineMutation,
  getCachedOfflineMutations,
  isOfflineNetworkError,
  type QueuedCreateExpensePayload,
} from '../../lib/offlineSyncQueue';
import { exportCsvDocument, triggerSuccessHaptic } from '../../lib/platform';
import { consumeRateLimit, formatRateLimitMessage, RATE_LIMITS } from '../../lib/rateLimiter';
import { db, supabase } from '../../lib/supabase';
import type { Profile } from '../../types';
import { SettleUpSheet } from './SettleUpSheet';

interface SharedExpenseItem {
  id: string;
  title: string;
  amountPaise: number;
  userSharePaise: number;
  userPaidPaise: number;
  expenseDate: string;
}

interface FriendDetailSnapshot {
  friendProfile: Profile;
  netPaise: number;
  sharedExpenses: SharedExpenseItem[];
}

const EXPENSE_PAGE_SIZE = 40;

/**
 * Friend ledger page showing bilateral balance, 1-tap instant settlement, nudge, and shared bills.
 */
export function FriendDetailPage() {
  const { userId: friendId } = useParams<{ userId: string }>();
  const [searchParams, setSearchParams] = useSearchParams();
  const settleGroupId = searchParams.get('groupId');
  const { user } = useAuth();
  const navigate = useNavigate();

  const [friendProfile, setFriendProfile] = useState<Profile | null>(null);
  const [netPaise, setNetPaise] = useState(0);
  const [groupNetPaise, setGroupNetPaise] = useState<number | null>(null);
  const [balanceLoaded, setBalanceLoaded] = useState(false);
  const [sharedExpenses, setSharedExpenses] = useState<SharedExpenseItem[]>([]);
  const [scanLimit, setScanLimit] = useState(EXPENSE_PAGE_SIZE);
  const [hasMoreExpenses, setHasMoreExpenses] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);

  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [expenseQuery, setExpenseQuery] = useState('');

  const [showSettle, setShowSettle] = useState(false);
  const [settleAmount, setSettleAmount] = useState('');
  const [settling, setSettling] = useState(false);
  const [settleError, setSettleError] = useState<string | null>(null);
  const [settledNotice, setSettledNotice] = useState<string | null>(null);
  const [idempotencyKey, setIdempotencyKey] = useState('');

  const [sendingReminder, setSendingReminder] = useState(false);
  const [reminderSent, setReminderSent] = useState(false);
  const [reminderError, setReminderError] = useState<string | null>(null);

  const [upiCopied, setUpiCopied] = useState(false);
  const [showUnfriend, setShowUnfriend] = useState(false);
  const [unfriending, setUnfriending] = useState(false);
  const [unfriendError, setUnfriendError] = useState<string | null>(null);

  const autoOpenedSettleRef = useRef(false);

  const load = useCallback(
    async (forceNetwork = false, targetLimit = EXPENSE_PAGE_SIZE) => {
      if (!user || !friendId) return;

      const cached = readCache<FriendDetailSnapshot>(
        user.id,
        CacheKey.friendDetail(friendId),
        STALE_TTL_MS
      );
      if (cached.data !== null && targetLimit === EXPENSE_PAGE_SIZE) {
        setFriendProfile(cached.data.friendProfile);
        setNetPaise(cached.data.netPaise);
        setBalanceLoaded(true);
        setSharedExpenses(cached.data.sharedExpenses);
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

      try {
        const [profileRes, summaryRes, balancesRes, groupBalancesRes, payerIdsRes, shareIdsRes] =
          await Promise.all([
            db.rpc('get_profile_for_user', { p_user_id: friendId }),
            typeof db?.rpc === 'function'
              ? db.rpc('get_counterparty_summary', { p_user_id: friendId })
              : Promise.resolve({ data: [], error: null }),
            supabase.rpc('get_friend_balances'),
            settleGroupId
              ? db.rpc('get_group_balances', { p_group_id: settleGroupId })
              : Promise.resolve({ data: null, error: null }),
            supabase
              .from('expense_payers')
              .select('expense_id')
              .eq('user_id', friendId)
              .limit(targetLimit),
            supabase
              .from('expense_shares')
              .select('expense_id')
              .eq('user_id', friendId)
              .limit(targetLimit),
          ]);

        if (balancesRes.error) throw balancesRes.error;

        const profileRows = ((profileRes.data as Profile[] | null) ?? []).filter(Boolean);
        const summaryRows = ((summaryRes.data as Profile[] | null) ?? []).filter(Boolean);
        let profile = profileRows[0] ?? summaryRows[0] ?? null;

        const nextNetPaise =
          ((balancesRes.data ?? []) as Array<{ other_user_id: string; net_paise: number }>).find(
            (r) => r.other_user_id === friendId
          )?.net_paise ?? 0;

        let nextGroupNetPaise: number | null = null;
        if (settleGroupId && Array.isArray(groupBalancesRes.data)) {
          const row = (
            groupBalancesRes.data as Array<{ other_user_id: string; net_paise: number }>
          ).find((r) => r.other_user_id === friendId);
          nextGroupNetPaise = row ? Number(row.net_paise ?? 0) : 0;
        }

        const candidateExpenseIds = Array.from(
          new Set([
            ...((payerIdsRes.data ?? []) as Array<{ expense_id: string }>).map((r) => r.expense_id),
            ...((shareIdsRes.data ?? []) as Array<{ expense_id: string }>).map((r) => r.expense_id),
          ])
        );

        let nextSharedExpenses: SharedExpenseItem[] = [];
        if (candidateExpenseIds.length > 0) {
          const expensesRes = await supabase
            .from('expenses')
            .select(
              'id, title, amount_paise, expense_date, created_at, expense_payers(user_id, amount_paise), expense_shares(user_id, amount_paise)'
            )
            .in('id', candidateExpenseIds)
            .is('deleted_at', null)
            .in('status', ['active', 'confirmed'])
            .order('expense_date', { ascending: false })
            .order('created_at', { ascending: false });

          if (expensesRes.error) throw expensesRes.error;

          const rows = (expensesRes.data ?? []) as Array<{
            id: string;
            title: string;
            amount_paise: number;
            expense_date: string | null;
            created_at: string;
            expense_payers: Array<{ user_id: string; amount_paise: number }>;
            expense_shares: Array<{ user_id: string; amount_paise: number }>;
          }>;

          setHasMoreExpenses(
            (payerIdsRes.data?.length ?? 0) >= targetLimit ||
              (shareIdsRes.data?.length ?? 0) >= targetLimit
          );

          nextSharedExpenses = rows
            .filter((row) => {
              const involved = new Set([
                ...(row.expense_payers ?? []).map((p) => p.user_id),
                ...(row.expense_shares ?? []).map((s) => s.user_id),
              ]);
              return involved.has(user.id) && involved.has(friendId);
            })
            .map((row) => ({
              id: row.id,
              title: row.title,
              amountPaise: Number(row.amount_paise),
              userPaidPaise:
                row.expense_payers?.find((p) => p.user_id === user.id)?.amount_paise ?? 0,
              userSharePaise:
                row.expense_shares?.find((s) => s.user_id === user.id)?.amount_paise ?? 0,
              expenseDate: row.expense_date ?? row.created_at,
            }));
        } else {
          setHasMoreExpenses(false);
        }

        if (!profile && (nextSharedExpenses.length > 0 || nextNetPaise !== 0)) {
          profile = {
            id: friendId,
            username: 'deleted',
            display_name: 'Deleted User',
            avatar_url: null,
            bio: null,
            upi_id: null,
            created_at: '',
            updated_at: '',
            deleted_at: '1',
          };
        }

        if (!profile) {
          if (cached.data === null) setError('Friend not found.');
          return;
        }

        setFriendProfile(profile);
        setNetPaise(Number(nextNetPaise));
        setGroupNetPaise(nextGroupNetPaise);
        setBalanceLoaded(true);
        setSharedExpenses(nextSharedExpenses);

        writeCache(user.id, CacheKey.friendDetail(friendId), {
          friendProfile: profile,
          netPaise: Number(nextNetPaise),
          sharedExpenses: nextSharedExpenses,
        });
      } catch {
        if (cached.data === null) {
          setError('Could not load this balance. Please try again.');
        }
      } finally {
        setLoading(false);
        setRefreshing(false);
        setLoadingMore(false);
      }
    },
    [friendId, settleGroupId, user]
  );

  useEffect(() => {
    setReminderSent(false);
    setReminderError(null);
    setScanLimit(EXPENSE_PAGE_SIZE);
    autoOpenedSettleRef.current = false;
    void load(false, EXPENSE_PAGE_SIZE);
  }, [friendId, load]);

  const currentUserId = user?.id ?? '';
  const offlineMutations = useMemo(
    () => (currentUserId ? getCachedOfflineMutations(currentUserId) : []),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [currentUserId, balanceLoaded, showSettle, settledNotice]
  );

  const effectiveNetPaise = useMemo(() => {
    const base = settleGroupId && groupNetPaise !== null ? groupNetPaise : netPaise;
    if (!currentUserId || !friendId || offlineMutations.length === 0) return base;
    const { friendDeltaById, groupDeltaById } = computeOfflineBalanceDeltas(
      currentUserId,
      offlineMutations
    );
    if (settleGroupId) {
      return base + (groupDeltaById.get(settleGroupId) ?? 0);
    }
    return base + (friendDeltaById.get(friendId) ?? 0);
  }, [currentUserId, friendId, groupNetPaise, netPaise, offlineMutations, settleGroupId]);

  const displayedSharedExpenses = useMemo(() => {
    if (!currentUserId || !friendId || offlineMutations.length === 0) return sharedExpenses;
    const deletedIds = new Set(
      offlineMutations
        .filter((m) => m.kind === 'delete_expense' && m.status !== 'failed')
        .map((m) => (m.payload as { p_expense_id: string }).p_expense_id)
    );
    const pendingWithFriend: SharedExpenseItem[] = offlineMutations
      .filter((m) => m.kind === 'create_expense' && m.status !== 'failed')
      .map((m) => ({ m, payload: m.payload as QueuedCreateExpensePayload }))
      .filter(({ payload }) => {
        const ids = new Set([
          ...payload.p_payers.map((p) => p.userId),
          ...payload.p_shares.map((s) => s.userId),
        ]);
        return ids.has(currentUserId) && ids.has(friendId);
      })
      .map(({ m, payload }) => ({
        id: m.id,
        title: `${payload.p_expense.title} (Queued)`,
        amountPaise: payload.p_expense.amount_paise,
        userPaidPaise: payload.p_payers
          .filter((p) => p.userId === currentUserId)
          .reduce((acc, p) => acc + p.amountPaise, 0),
        userSharePaise: payload.p_shares
          .filter((s) => s.userId === currentUserId)
          .reduce((acc, s) => acc + s.amountPaise, 0),
        expenseDate: payload.p_expense.expense_date,
      }));
    return [...pendingWithFriend, ...sharedExpenses.filter((e) => !deletedIds.has(e.id))];
  }, [currentUserId, friendId, offlineMutations, sharedExpenses]);

  const resolveInitialSettleAmount = useCallback(() => {
    const raw = searchParams.get('amount');
    if (raw) {
      const num = Number(raw);
      if (Number.isFinite(num) && num > 0) {
        const outstandingRupees = Math.abs(effectiveNetPaise) / 100;
        const bounded = outstandingRupees > 0 ? Math.min(num, outstandingRupees) : num;
        return bounded.toFixed(2);
      }
    }
    return effectiveNetPaise !== 0 ? (Math.abs(effectiveNetPaise) / 100).toFixed(2) : '';
  }, [effectiveNetPaise, searchParams]);

  const openSettle = useCallback(() => {
    setSettleError(null);
    setSettleAmount(resolveInitialSettleAmount());
    setShowSettle(true);
  }, [resolveInitialSettleAmount]);

  const closeSettle = useCallback(() => {
    setShowSettle(false);
    setSettleAmount('');
    setSettleError(null);
    setIdempotencyKey('');
    if (searchParams.has('settle') || searchParams.has('groupId') || searchParams.has('amount')) {
      setSearchParams({}, { replace: true });
    }
  }, [searchParams, setSearchParams]);

  useEffect(() => {
    if (autoOpenedSettleRef.current) return;
    if (
      balanceLoaded &&
      effectiveNetPaise !== 0 &&
      !friendProfile?.deleted_at &&
      searchParams.get('settle') === '1'
    ) {
      autoOpenedSettleRef.current = true;
      openSettle();
    }
  }, [balanceLoaded, effectiveNetPaise, friendProfile?.deleted_at, openSettle, searchParams]);

  const handleInstantSettle = async () => {
    if (!user || !friendId) return;
    setSettleError(null);
    const paise = parseINR(settleAmount);
    if (!paise || paise <= 0) {
      setSettleError('Enter a valid amount greater than zero.');
      return;
    }
    const outstanding = Math.abs(effectiveNetPaise);
    if (outstanding > 0 && paise > outstanding) {
      setSettleError(`Amount exceeds outstanding balance (${formatINR(outstanding)}).`);
      return;
    }

    const limitResult = consumeRateLimit(
      'settlementPropose',
      RATE_LIMITS.settlementPropose,
      user.id
    );
    if (!limitResult.allowed) {
      setSettleError(formatRateLimitMessage('settlements', limitResult.retryAfterSeconds));
      return;
    }

    setSettling(true);
    try {
      const key = idempotencyKey || crypto.randomUUID();
      setIdempotencyKey(key);
      const direction = effectiveNetPaise > 0 ? 'received' : 'paid';
      const settlementPayload = {
        p_other_user_id: friendId,
        p_amount_paise: paise,
        p_idempotency_key: key,
        p_direction: direction as 'paid' | 'received',
        p_group_id: settleGroupId ?? null,
      };
      const markStaleOfflineSafe = markLedgerCachesStale ?? invalidateLedgerCaches;

      const saveSettlementOffline = async () => {
        await enqueueOfflineMutation(user.id, 'record_settlement', settlementPayload, {
          friendName: friendProfile?.display_name ?? 'friend',
        });
        closeSettle();
        void triggerSuccessHaptic();
        setSettledNotice(
          `Saved ${formatINR(paise)} settlement offline with ${friendProfile?.display_name ?? 'friend'} — will sync when online.`
        );
        markStaleOfflineSafe(user.id);
        window.dispatchEvent(new CustomEvent('fs:ledger-updated'));
      };

      if (typeof navigator !== 'undefined' && navigator.onLine === false) {
        await saveSettlementOffline();
        return;
      }

      const { error: rpcError } = await db.rpc('record_instant_settlement', {
        p_other_user_id: friendId,
        p_amount_paise: paise,
        p_idempotency_key: key,
        p_direction: direction,
        ...(settleGroupId ? { p_group_id: settleGroupId } : {}),
      });

      if (rpcError) {
        if (isOfflineNetworkError(rpcError)) {
          await saveSettlementOffline();
          return;
        }
        setSettleError(
          toSafeErrorMessage(rpcError, 'Could not record settlement. Please try again.')
        );
        return;
      }

      closeSettle();
      void triggerSuccessHaptic();
      setSettledNotice(
        `Settled ${formatINR(paise)} with ${friendProfile?.display_name ?? 'friend'}.`
      );
      invalidateLedgerCaches(user.id);
      if (settleGroupId) invalidateCache(user.id, CacheKey.groupDetail(settleGroupId));
      window.dispatchEvent(new CustomEvent('fs:ledger-updated'));
      await load(true, scanLimit);
    } catch (err) {
      if (isOfflineNetworkError(err)) {
        const key = idempotencyKey || crypto.randomUUID();
        const direction = effectiveNetPaise > 0 ? 'received' : 'paid';
        await enqueueOfflineMutation(
          user.id,
          'record_settlement',
          {
            p_other_user_id: friendId,
            p_amount_paise: paise,
            p_idempotency_key: key,
            p_direction: direction,
            p_group_id: settleGroupId ?? null,
          },
          { friendName: friendProfile?.display_name ?? 'friend' }
        );
        closeSettle();
        void triggerSuccessHaptic();
        setSettledNotice(
          `Saved ${formatINR(paise)} settlement offline with ${friendProfile?.display_name ?? 'friend'} — will sync when online.`
        );
        (markLedgerCachesStale ?? invalidateLedgerCaches)(user.id);
        window.dispatchEvent(new CustomEvent('fs:ledger-updated'));
        return;
      }
      setSettleError(toSafeErrorMessage(err, 'Could not record settlement. Please try again.'));
    } finally {
      setSettling(false);
    }
  };

  const handleSendReminder = async () => {
    if (!friendId || sendingReminder || reminderSent) return;
    setSendingReminder(true);
    setReminderError(null);
    try {
      const { error: rpcErr } = await db.rpc('send_payment_reminder', {
        p_friend_id: friendId,
        p_group_id: settleGroupId ?? null,
      });
      if (rpcErr) {
        const msg =
          typeof rpcErr === 'object' && rpcErr !== null && 'message' in rpcErr
            ? String((rpcErr as { message: unknown }).message ?? '')
            : '';
        if (/already sent|cooldown|12 hour/i.test(msg)) {
          setReminderSent(true);
          setReminderError('Reminder already sent recently. Try again in 12 hours.');
        } else {
          setReminderError(toSafeErrorMessage(rpcErr, 'Could not send reminder right now.'));
        }
        return;
      }
      setReminderSent(true);
    } catch (err) {
      setReminderError(toSafeErrorMessage(err, 'Could not send reminder right now.'));
    } finally {
      setSendingReminder(false);
    }
  };

  const handleUnfriend = async () => {
    if (!user || !friendId || unfriending) return;
    setUnfriending(true);
    setUnfriendError(null);
    try {
      const { error: rpcErr } = await db.rpc('unfriend', { p_friend_id: friendId });
      if (rpcErr) {
        const msg =
          typeof rpcErr === 'object' && rpcErr !== null && 'message' in rpcErr
            ? String((rpcErr as { message: unknown }).message ?? '')
            : '';
        setUnfriendError(
          /unsettled|balance|pending/i.test(msg)
            ? msg
            : toSafeErrorMessage(rpcErr, 'Could not remove friend right now.')
        );
        return;
      }
      invalidateLedgerCaches(user.id);
      navigate(ROUTES.friends, { replace: true });
    } catch (err) {
      setUnfriendError(toSafeErrorMessage(err, 'Could not remove friend right now.'));
    } finally {
      setUnfriending(false);
    }
  };

  const filteredExpenses = useMemo(() => {
    const q = expenseQuery.trim().toLowerCase();
    if (!q) return displayedSharedExpenses;
    return displayedSharedExpenses.filter((exp) => exp.title.toLowerCase().includes(q));
  }, [displayedSharedExpenses, expenseQuery]);

  const handleExportCsv = () => {
    const csv = buildCsvDocument(
      ['Title', 'Total (INR)', 'You Paid (INR)', 'Your Share (INR)', 'Date'],
      filteredExpenses.map((exp) => [
        exp.title,
        (exp.amountPaise / 100).toFixed(2),
        (exp.userPaidPaise / 100).toFixed(2),
        (exp.userSharePaise / 100).toFixed(2),
        exp.expenseDate.slice(0, 10),
      ])
    );
    const slug = (friendProfile?.username || 'friend').replace(/[^a-z0-9_-]/gi, '');
    void exportCsvDocument(`fall-split-${slug}.csv`, csv);
  };

  if (loading) {
    return (
      <div className="flex justify-center py-16">
        <Spinner size={30} />
      </div>
    );
  }

  if (error || !friendProfile) {
    return (
      <div className="p-4">
        <ErrorMessage message={error ?? 'Friend not found.'} />
      </div>
    );
  }

  const isDeleted = Boolean(friendProfile.deleted_at || friendProfile.username === 'deleted');
  const hasValidUpi = !isDeleted && isValidUpiId(friendProfile.upi_id);

  return (
    <div>
      <PageHeader
        title={friendProfile.display_name}
        subtitle={refreshing ? 'Refreshing…' : undefined}
        back={ROUTES.friends}
        actions={
          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={() => void load(true, scanLimit)}
              className="btn-ghost min-h-9 rounded-full p-2"
              aria-label="Refresh friend balance"
              disabled={refreshing}
            >
              <RefreshCw size={17} className={refreshing ? 'animate-spin' : ''} />
            </button>
            {!isDeleted && (
              <button
                type="button"
                onClick={() => {
                  setUnfriendError(null);
                  setShowUnfriend(true);
                }}
                className="btn-ghost min-h-9 rounded-full p-2 text-[rgb(var(--color-negative))]"
                aria-label="Remove friend"
              >
                <UserMinus size={17} />
              </button>
            )}
          </div>
        }
      />

      <div className="page-content space-y-4 pt-4">
        {/* Friend summary hero */}
        <section className="card-elevated space-y-4 text-center">
          <div className="flex flex-col items-center gap-2">
            <div className="rounded-full p-0.5 ring-2 ring-[rgb(var(--color-accent)/0.2)]">
              <Avatar src={friendProfile.avatar_url} name={friendProfile.display_name} size={64} />
            </div>
            <div>
              <p className="text-primary text-base font-semibold">{friendProfile.display_name}</p>
              <p className="text-muted text-xs">@{friendProfile.username}</p>
              {friendProfile.bio && (
                <p className="text-secondary mt-1 max-w-xs text-xs">{friendProfile.bio}</p>
              )}
            </div>
            {hasValidUpi && friendProfile.upi_id && (
              <button
                type="button"
                onClick={async () => {
                  const ok = await copyTextToClipboard(friendProfile.upi_id ?? '');
                  if (ok) {
                    setUpiCopied(true);
                    setTimeout(() => setUpiCopied(false), 2000);
                  }
                }}
                className="chip cursor-pointer font-mono text-[11px]"
                aria-label="Copy UPI ID"
              >
                {upiCopied ? (
                  <>
                    <Check size={12} className="text-[rgb(var(--color-positive))]" />
                    Copied UPI ID
                  </>
                ) : (
                  <>
                    <Copy size={12} aria-hidden="true" />
                    {friendProfile.upi_id}
                  </>
                )}
              </button>
            )}
          </div>

          <div className="border-t border-[rgb(var(--color-border)/0.7)] pt-3">
            {effectiveNetPaise === 0 ? (
              <p className="text-secondary text-sm font-medium">All settled up</p>
            ) : effectiveNetPaise > 0 ? (
              <>
                <p className="text-muted text-xs">
                  {friendProfile.display_name} owes you{settleGroupId ? ' in this group' : ''}
                </p>
                <p className="text-positive mt-0.5 text-2xl font-bold tabular-nums">
                  {formatINR(effectiveNetPaise)}
                </p>
              </>
            ) : (
              <>
                <p className="text-muted text-xs">
                  You owe {friendProfile.display_name}
                  {settleGroupId ? ' in this group' : ''}
                </p>
                <p className="text-negative mt-0.5 text-2xl font-bold tabular-nums">
                  {formatINR(Math.abs(effectiveNetPaise))}
                </p>
              </>
            )}
          </div>

          {!isDeleted && (
            <div className="flex flex-wrap justify-center gap-2">
              {effectiveNetPaise !== 0 && (
                <button type="button" onClick={openSettle} className="btn-primary flex-1">
                  Settle up
                </button>
              )}
              {effectiveNetPaise > 0 && (
                <button
                  type="button"
                  onClick={() => void handleSendReminder()}
                  disabled={sendingReminder || reminderSent}
                  className="btn-secondary flex-1"
                >
                  {sendingReminder ? (
                    <Spinner size={15} />
                  ) : reminderSent ? (
                    <>
                      <Check size={15} /> Reminded
                    </>
                  ) : (
                    <>
                      <BellRing size={15} aria-hidden="true" /> Remind
                    </>
                  )}
                </button>
              )}
              <Link
                to={`${ROUTES.newExpense}?friendId=${encodeURIComponent(friendId ?? '')}`}
                className="btn-secondary flex-1"
              >
                <Plus size={15} aria-hidden="true" />
                Add bill
              </Link>
            </div>
          )}

          {reminderError && <ErrorMessage message={reminderError} />}
        </section>

        {settledNotice && (
          <div
            className="flex items-center gap-2.5 rounded-2xl border border-[rgb(var(--color-positive)/0.3)] bg-[rgb(var(--color-positive)/0.08)] px-4 py-3 text-sm"
            role="status"
          >
            <CheckCircle2
              size={18}
              className="flex-shrink-0 text-[rgb(var(--color-positive))]"
              aria-hidden="true"
            />
            <span className="text-primary flex-1 font-medium">{settledNotice}</span>
          </div>
        )}

        {/* Shared expenses */}
        <section aria-labelledby="shared-expenses-heading" className="space-y-2.5">
          <div className="flex items-center justify-between px-1">
            <h2 id="shared-expenses-heading" className="section-label !mb-0 !px-0">
              Shared Expenses ({displayedSharedExpenses.length})
            </h2>
            {filteredExpenses.length > 0 && (
              <button
                type="button"
                onClick={handleExportCsv}
                className="text-muted hover:text-primary inline-flex items-center gap-1 text-xs font-medium"
              >
                <Download size={13} aria-hidden="true" />
                CSV
              </button>
            )}
          </div>

          {displayedSharedExpenses.length >= 4 && (
            <div className="relative">
              <Search
                size={15}
                className="text-muted pointer-events-none absolute top-1/2 left-3.5 -translate-y-1/2"
                aria-hidden="true"
              />
              <input
                type="search"
                value={expenseQuery}
                onChange={(event) => setExpenseQuery(event.target.value)}
                placeholder="Filter shared expenses…"
                aria-label="Filter shared expenses"
                className="input py-2 pl-9 text-sm"
              />
            </div>
          )}

          {filteredExpenses.length === 0 ? (
            <EmptyState
              icon={Receipt}
              title="No shared expenses yet"
              description="Add a bill together to start tracking your balance."
            />
          ) : (
            <div className="card-grouped divide-y divide-[rgb(var(--color-border)/0.7)]">
              {filteredExpenses.map((exp) => {
                const net = exp.userPaidPaise - exp.userSharePaise;
                return (
                  <Link key={exp.id} to={ROUTES.expenseDetail(exp.id)} className="list-row">
                    <div className="min-w-0 flex-1">
                      <p className="text-primary truncate text-sm font-medium">{exp.title}</p>
                      <p className="text-muted text-xs">
                        {formatDate(exp.expenseDate)} · Total {formatINR(exp.amountPaise)}
                      </p>
                    </div>
                    <div className="text-right">
                      {net > 0 ? (
                        <p className="text-positive text-xs font-semibold tabular-nums">
                          +{formatINR(net)}
                        </p>
                      ) : net < 0 ? (
                        <p className="text-negative text-xs font-semibold tabular-nums">
                          -{formatINR(Math.abs(net))}
                        </p>
                      ) : (
                        <p className="text-muted text-xs">Settled</p>
                      )}
                    </div>
                  </Link>
                );
              })}
            </div>
          )}

          {hasMoreExpenses && (
            <button
              type="button"
              onClick={() => {
                const next = scanLimit + EXPENSE_PAGE_SIZE;
                setScanLimit(next);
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

      <SettleUpSheet
        open={showSettle}
        onClose={closeSettle}
        friendName={friendProfile.display_name}
        friendUpiId={friendProfile.upi_id}
        effectiveNetPaise={effectiveNetPaise}
        amount={settleAmount}
        onAmountChange={setSettleAmount}
        settling={settling}
        error={settleError}
        onSubmit={() => void handleInstantSettle()}
        isGroupScoped={Boolean(settleGroupId)}
      />

      {showUnfriend && (
        <SheetDialog
          onClose={() => setShowUnfriend(false)}
          title={`Remove ${friendProfile.display_name}?`}
        >
          <div className="space-y-4">
            <p className="text-secondary text-xs">
              You can only remove a friend after both ledgers are settled.
            </p>
            {unfriendError && <ErrorMessage message={unfriendError} />}
            <div className="flex gap-2.5">
              <button
                type="button"
                onClick={() => setShowUnfriend(false)}
                className="btn-secondary flex-1"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={() => void handleUnfriend()}
                disabled={unfriending}
                className="btn-destructive flex-1"
              >
                {unfriending ? <Spinner size={16} /> : 'Remove friend'}
              </button>
            </div>
          </div>
        </SheetDialog>
      )}
    </div>
  );
}
