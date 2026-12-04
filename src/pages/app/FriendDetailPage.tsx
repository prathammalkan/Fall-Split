import { lazy, Suspense, useEffect, useState, useCallback, useMemo, useRef } from 'react';
import { useParams, useNavigate, useSearchParams, Link } from 'react-router-dom';
import {
  Plus,
  Handshake,
  ExternalLink,
  AlertCircle,
  Check,
  X,
  Clock,
  AlertTriangle,
  ShieldCheck,
  Copy,
  QrCode,
  Receipt,
  Bell,
  RefreshCw,
  UserMinus,
  Search,
  Download,
} from 'lucide-react';
import { format } from 'date-fns';
import { useAuth } from '../../context/AuthContext';
import { supabase, db } from '../../lib/supabase';
import {
  readCache,
  writeCache,
  invalidateCache,
  invalidateLedgerCaches,
  CacheKey,
} from '../../lib/pageCache';
import { consumeRateLimit, formatRateLimitMessage, RATE_LIMITS } from '../../lib/rateLimiter';
import { buildSafeUpiUrl, isValidUpiId, toSafeErrorMessage } from '../../lib/errorMessages';
import { copyTextToClipboard } from '../../lib/clipboard';
import { PageHeader } from '../../components/layout/PageHeader';
import { Avatar } from '../../components/ui/Avatar';
import { Spinner } from '../../components/ui/Spinner';
import { ErrorMessage } from '../../components/ui/ErrorMessage';
import { SheetDialog } from '../../components/ui/SheetDialog';
import { formatINR, parseINR } from '../../lib/formatINR';
import { parseLocalDate } from '../../lib/date';
import type { Profile } from '../../types';

const QRCode = lazy(() => import('react-qr-code'));
const FRIEND_EXPENSE_SCAN_STEP = 150;

function sanitizeCsvCell(value: string): string {
  const neutralized = /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
  return `"${neutralized.replace(/"/g, '""')}"`;
}

interface PendingSettlementItem {
  id: string;
  payer_id: string;
  recipient_id: string;
  amount_paise: number;
  status: string;
  created_at: string;
}

interface SharedExpenseItem {
  id: string;
  title: string;
  amount_paise: number;
  user_share_paise: number;
  user_paid_paise: number;
  expense_date: string;
  status: string;
  created_at: string;
}

export function FriendDetailPage() {
  const { userId: friendId } = useParams<{ userId: string }>();
  const { user } = useAuth();
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const settleGroupId = searchParams.get('groupId');
  const [friendProfile, setFriendProfile] = useState<Profile | null>(null);
  const [netPaise, setNetPaise] = useState(0);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [settling, setSettling] = useState(false);
  const [settleAmount, setSettleAmount] = useState('');
  const [settleError, setSettleError] = useState<string | null>(null);
  const [showSettle, setShowSettle] = useState(false);
  const [showConfirmDialog, setShowConfirmDialog] = useState(false);
  const [showUpiQr, setShowUpiQr] = useState(false);
  const [upiCopied, setUpiCopied] = useState(false);
  const [balanceLoaded, setBalanceLoaded] = useState(false);
  const [settlementKey, setSettlementKey] = useState('');
  const [actionLoading, setActionLoading] = useState<string | null>(null);
  const autoOpenedSettleRef = useRef(false);

  // Requirement D2: Reported payment notice state
  const [reportedNotice, setReportedNotice] = useState<string | null>(null);

  // Payment reminder state
  const [sendingReminder, setSendingReminder] = useState(false);
  const [reminderSent, setReminderSent] = useState(false);
  const [reminderError, setReminderError] = useState<string | null>(null);

  // Requirement D & F: Pending items & shared expenses
  const [pendingSettlements, setPendingSettlements] = useState<PendingSettlementItem[]>([]);
  const [sharedExpenses, setSharedExpenses] = useState<SharedExpenseItem[]>([]);
  const [expenseScanLimit, setExpenseScanLimit] = useState(FRIEND_EXPENSE_SCAN_STEP);
  const [hasMoreExpenses, setHasMoreExpenses] = useState(false);
  const [loadingMoreExpenses, setLoadingMoreExpenses] = useState(false);
  const [expenseQuery, setExpenseQuery] = useState('');

  // Unfriend confirmation
  const [showUnfriendConfirm, setShowUnfriendConfirm] = useState(false);
  const [unfriending, setUnfriending] = useState(false);
  const [unfriendError, setUnfriendError] = useState<string | null>(null);

  const pendingExpenses = useMemo(
    () => sharedExpenses.filter((e) => e.status === 'pending_approval' || e.status === 'disputed'),
    [sharedExpenses]
  );

  const filteredSharedExpenses = useMemo(() => {
    const q = expenseQuery.trim().toLowerCase();
    if (!q) return sharedExpenses;
    return sharedExpenses.filter((exp) => exp.title.toLowerCase().includes(q));
  }, [expenseQuery, sharedExpenses]);

  const load = useCallback(
    async (forceRefresh = false, scanLimit = FRIEND_EXPENSE_SCAN_STEP) => {
      if (!friendId || !user) return;
      const cached =
        scanLimit === FRIEND_EXPENSE_SCAN_STEP
          ? readCache<{
              friendProfile: Profile;
              netPaise: number;
              pendingSettlements: PendingSettlementItem[];
              sharedExpenses?: SharedExpenseItem[];
              pendingExpenses?: SharedExpenseItem[];
            }>(user.id, CacheKey.friendDetail(friendId))
          : { data: null, isStale: true };

      if (cached.data !== null) {
        setFriendProfile(cached.data.friendProfile);
        setNetPaise(cached.data.netPaise);
        setPendingSettlements(cached.data.pendingSettlements);
        setSharedExpenses(cached.data.sharedExpenses ?? cached.data.pendingExpenses ?? []);
        setBalanceLoaded(true);
        setLoading(false);
        if (!cached.isStale && !forceRefresh) {
          return;
        }
        setRefreshing(true);
      } else if (scanLimit === FRIEND_EXPENSE_SCAN_STEP) {
        setLoading(true);
      }
      setError(null);
      try {
        // Run profile, balances, pending settlements, and shared expenses in parallel
        const [profileRes, balancesRes, settlementsRes, expensesRes] = await Promise.all([
          db.rpc('get_profile_for_user', { p_user_id: friendId }),
          supabase.rpc('get_friend_balances'),
          supabase
            .from('settlements')
            .select('id, payer_id, recipient_id, amount_paise, status, created_at')
            .or(
              `and(payer_id.eq.${user.id},recipient_id.eq.${friendId}),and(payer_id.eq.${friendId},recipient_id.eq.${user.id})`
            )
            .in('status', ['proposed', 'pending'])
            .order('created_at', { ascending: false }),
          Promise.resolve(
            supabase
              .from('expenses')
              .select(
                `
            id, title, amount_paise, expense_date, status, created_at,
            expense_payers (user_id, amount_paise),
            expense_shares (user_id, amount_paise)
          `
              )
              .in('status', ['active', 'confirmed', 'pending_approval', 'disputed'])
              .order('expense_date', { ascending: false })
              .limit(scanLimit)
          ).catch(() => ({ data: null })),
        ]);

        const profile = profileRes.data?.[0] as Profile | undefined;
        if (profileRes.error || !profile) {
          if (cached.data === null) setError('User not found.');
          return;
        }
        if (balancesRes.error) throw balancesRes.error;
        if (settlementsRes.error) throw settlementsRes.error;

        const balanceRows = (balancesRes.data ?? []) as {
          other_user_id: string;
          net_paise: number;
        }[];
        const friendBal = balanceRows.find((b) => b.other_user_id === friendId);
        const nextNetPaise = friendBal ? Number(friendBal.net_paise) : 0;
        const nextPendingSettlements = (settlementsRes.data ?? []) as PendingSettlementItem[];

        interface RawExpenseRow {
          id: string;
          title: string;
          amount_paise: number;
          expense_date?: string | null;
          status: string;
          created_at: string;
          expense_payers: Array<{ user_id: string; amount_paise: number }>;
          expense_shares: Array<{ user_id: string; amount_paise: number }>;
        }
        const rawExps = (expensesRes.data ?? []) as unknown as RawExpenseRow[];
        setHasMoreExpenses(rawExps.length >= scanLimit);
        const nextSharedExpenses: SharedExpenseItem[] = rawExps
          .filter((e) => {
            const users = new Set([
              ...(e.expense_payers?.map((p) => p.user_id) ?? []),
              ...(e.expense_shares?.map((s) => s.user_id) ?? []),
            ]);
            return users.has(user.id) && users.has(friendId);
          })
          .map((e) => {
            const myShare = e.expense_shares?.find((s) => s.user_id === user.id);
            const myPaid = e.expense_payers?.find((p) => p.user_id === user.id);
            return {
              id: e.id,
              title: e.title,
              amount_paise: e.amount_paise,
              user_share_paise: myShare?.amount_paise ?? 0,
              user_paid_paise: myPaid?.amount_paise ?? 0,
              expense_date: e.expense_date ?? e.created_at,
              status: e.status,
              created_at: e.created_at,
            };
          });

        setFriendProfile(profile);
        setNetPaise(nextNetPaise);
        setBalanceLoaded(true);
        setPendingSettlements(nextPendingSettlements);
        setSharedExpenses(nextSharedExpenses);

        writeCache(user.id, CacheKey.friendDetail(friendId), {
          friendProfile: profile,
          netPaise: nextNetPaise,
          pendingSettlements: nextPendingSettlements,
          sharedExpenses: nextSharedExpenses,
        });
      } catch {
        if (cached.data === null) {
          setError('Could not load this balance. Please try again.');
        }
      } finally {
        setLoading(false);
        setRefreshing(false);
        setLoadingMoreExpenses(false);
      }
    },
    [friendId, user]
  );

  useEffect(() => {
    void Promise.resolve().then(() => load(false, FRIEND_EXPENSE_SCAN_STEP));
  }, [load]);

  useEffect(() => {
    void Promise.resolve().then(() => {
      setReminderSent(false);
      setReminderError(null);
      setExpenseScanLimit(FRIEND_EXPENSE_SCAN_STEP);
    });
  }, [friendId]);

  const resolveInitialSettleAmount = useCallback(() => {
    const rawAmount = searchParams.get('amount');
    if (rawAmount) {
      const parsed = Number(rawAmount);
      if (Number.isFinite(parsed) && parsed > 0) {
        const outstandingRupees = Math.abs(netPaise) / 100;
        const bounded = outstandingRupees > 0 ? Math.min(parsed, outstandingRupees) : parsed;
        return bounded.toFixed(2);
      }
    }
    return netPaise !== 0 ? (Math.abs(netPaise) / 100).toFixed(2) : '';
  }, [netPaise, searchParams]);

  const openSettleSheet = useCallback(
    (prefillRupees?: string) => {
      setSettleError(null);
      setSettleAmount(prefillRupees ?? resolveInitialSettleAmount());
      setShowSettle(true);
    },
    [resolveInitialSettleAmount]
  );

  // Auto-open Settle Up sheet once when navigated via ?settle=1
  useEffect(() => {
    if (autoOpenedSettleRef.current) return;
    if (balanceLoaded && netPaise < 0 && searchParams.get('settle') === '1') {
      autoOpenedSettleRef.current = true;
      void Promise.resolve().then(() => openSettleSheet());
    }
  }, [balanceLoaded, netPaise, searchParams, openSettleSheet]);

  const handleCopyUpiId = async () => {
    if (!friendProfile?.upi_id) return;
    const copied = await copyTextToClipboard(friendProfile.upi_id);
    setUpiCopied(copied);
    if (copied) {
      setTimeout(() => setUpiCopied(false), 2000);
    }
  };

  const handleOpenConfirm = () => {
    setSettleError(null);
    const paise = parseINR(settleAmount);
    if (!paise || paise <= 0) {
      setSettleError('Enter a valid amount greater than zero.');
      return;
    }

    const outstanding = Math.abs(netPaise);
    if (paise > outstanding && outstanding > 0) {
      setSettleError(
        `This is more than the outstanding amount (${formatINR(outstanding)}). Are you sure? Enter the correct amount to continue.`
      );
      return;
    }

    if (netPaise >= 0) {
      setSettleError(
        `You are not the one who owes money in this relationship. Ask ${friendProfile?.display_name ?? 'them'} to record payment instead.`
      );
      return;
    }

    setShowConfirmDialog(true);
  };

  const handleConfirmAndSendNotice = async () => {
    if (!user || !friendId) return;
    setSettleError(null);
    const paise = parseINR(settleAmount);
    if (!paise || paise <= 0) return;

    const limitResult = consumeRateLimit(
      'settlementPropose',
      RATE_LIMITS.settlementPropose,
      user.id
    );
    if (!limitResult.allowed) {
      setSettleError(formatRateLimitMessage('settlement requests', limitResult.retryAfterSeconds));
      setShowConfirmDialog(false);
      return;
    }

    setSettling(true);
    try {
      const idempotencyKey = settlementKey || crypto.randomUUID();
      setSettlementKey(idempotencyKey);
      const { error: insErr } = await db.rpc('propose_settlement', {
        p_recipient_id: friendId,
        p_amount_paise: paise,
        p_idempotency_key: idempotencyKey,
        ...(settleGroupId ? { p_group_id: settleGroupId } : {}),
      });

      if (insErr) {
        setSettleError(
          toSafeErrorMessage(insErr, 'Could not create settlement. Please try again.')
        );
        setShowConfirmDialog(false);
        return;
      }

      setShowConfirmDialog(false);
      setShowSettle(false);
      setSettleAmount('');
      setSettlementKey('');
      setReportedNotice(
        `Payment of ${formatINR(paise)} reported to ${friendProfile?.display_name}. Awaiting their confirmation. Unconfirmed payments do not reduce your confirmed balance until accepted.`
      );
      invalidateLedgerCaches(user.id);
      if (settleGroupId) {
        invalidateCache(user.id, CacheKey.groupDetail(settleGroupId));
      }
      await load(true, expenseScanLimit);
    } catch (err) {
      setSettleError(toSafeErrorMessage(err, 'Could not create settlement. Please try again.'));
      setShowConfirmDialog(false);
    } finally {
      setSettling(false);
    }
  };

  // Recipient actions (Requirement D3)
  const handleRespondSettlement = async (settlementId: string, action: 'confirm' | 'reject') => {
    if (!user) return;
    setActionLoading(settlementId);
    setError(null);
    try {
      const { error: rpcErr } = await db.rpc('respond_to_settlement', {
        p_settlement_id: settlementId,
        p_action: action,
      });
      if (rpcErr) {
        setError(
          toSafeErrorMessage(
            rpcErr,
            `Could not ${action === 'confirm' ? 'confirm' : 'decline'} payment.`
          )
        );
        return;
      }
      invalidateLedgerCaches(user.id);
      await load(true);
    } catch (err) {
      setError(
        toSafeErrorMessage(
          err,
          `Could not ${action === 'confirm' ? 'confirm' : 'decline'} payment.`
        )
      );
    } finally {
      setActionLoading(null);
    }
  };

  // Payer cancel action
  const handleCancelSettlement = async (settlementId: string) => {
    if (!user) return;
    setActionLoading(settlementId);
    setError(null);
    try {
      const { error: rpcErr } = await db.rpc('cancel_settlement', {
        p_settlement_id: settlementId,
      });
      if (rpcErr) {
        setError(toSafeErrorMessage(rpcErr, 'Could not cancel payment.'));
        return;
      }
      invalidateLedgerCaches(user.id);
      await load(true);
    } catch (err) {
      setError(toSafeErrorMessage(err, 'Could not cancel payment.'));
    } finally {
      setActionLoading(null);
    }
  };

  const handleSendReminder = async () => {
    if (!friendId || sendingReminder || reminderSent) return;
    if (typeof db?.rpc !== 'function') return;
    setSendingReminder(true);
    setReminderError(null);
    try {
      const { error: rpcErr } = await db.rpc('send_payment_reminder', {
        p_friend_id: friendId,
        p_group_id: null,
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
          setReminderSent(true);
        } else {
          setReminderError(
            toSafeErrorMessage(rpcErr, 'Could not send payment reminder. Please try again.')
          );
        }
        return;
      }
      setReminderSent(true);
    } catch (err) {
      setReminderError(
        toSafeErrorMessage(err, 'Could not send payment reminder. Please try again.')
      );
    } finally {
      setSendingReminder(false);
    }
  };

  const handleUnfriend = async () => {
    if (!user || !friendId || unfriending) return;
    if (typeof db?.rpc !== 'function') return;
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
          /unsettled|balance|pending|settlement/i.test(msg)
            ? msg
            : toSafeErrorMessage(rpcErr, 'Could not remove friend right now.')
        );
        return;
      }
      invalidateLedgerCaches(user.id);
      navigate('/friends', { replace: true });
    } catch (err) {
      setUnfriendError(toSafeErrorMessage(err, 'Could not remove friend right now.'));
    } finally {
      setUnfriending(false);
    }
  };

  const handleExportCsv = () => {
    const header = ['Title', 'Total (INR)', 'You Paid (INR)', 'Your Share (INR)', 'Date', 'Status'];
    const lines = filteredSharedExpenses.map((exp) =>
      [
        sanitizeCsvCell(exp.title),
        (exp.amount_paise / 100).toFixed(2),
        (exp.user_paid_paise / 100).toFixed(2),
        (exp.user_share_paise / 100).toFixed(2),
        sanitizeCsvCell(exp.expense_date.slice(0, 10)),
        sanitizeCsvCell(exp.status),
      ].join(',')
    );
    const csv = [header.join(','), ...lines].join('\r\n');
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `fall-split-${(friendProfile?.username || 'friend').replace(/[^a-z0-9_-]/gi, '')}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  if (loading)
    return (
      <div className="flex justify-center py-16">
        <Spinner size={32} />
      </div>
    );
  if (error || !friendProfile)
    return (
      <div className="p-4">
        <ErrorMessage message={error ?? 'Not found'} />
      </div>
    );

  const hasValidUpi = isValidUpiId(friendProfile.upi_id);
  const outstandingPaise = Math.abs(netPaise);
  const halfOutstandingPaise = Math.round(outstandingPaise / 2);
  const paiseToSettle = parseINR(settleAmount) || outstandingPaise;
  const upiLink =
    netPaise < 0 && hasValidUpi
      ? buildSafeUpiUrl(friendProfile.upi_id, paiseToSettle, friendProfile.display_name)
      : null;

  return (
    <div>
      <PageHeader
        title={friendProfile.display_name}
        subtitle={refreshing ? 'Refreshing…' : undefined}
        back
        actions={
          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={() => void load(true, expenseScanLimit)}
              className="btn-ghost min-h-10 rounded-full p-2"
              aria-label="Refresh friend balance"
              disabled={refreshing}
            >
              <RefreshCw size={18} className={refreshing ? 'animate-spin' : ''} />
            </button>
            <button
              type="button"
              onClick={() => {
                setUnfriendError(null);
                setShowUnfriendConfirm(true);
              }}
              className="btn-ghost min-h-10 rounded-full p-2 text-[rgb(var(--color-negative))]"
              aria-label="Remove friend"
              title="Remove friend"
            >
              <UserMinus size={18} />
            </button>
          </div>
        }
      />
      <div className="page-content space-y-4 pt-4">
        {/* Profile card */}
        <div className="card-elevated flex flex-col items-center gap-3 text-center">
          <div className="rounded-full p-1 ring-2 ring-[rgb(var(--color-accent)/0.22)]">
            <Avatar src={friendProfile.avatar_url} name={friendProfile.display_name} size={68} />
          </div>
          <div className="text-center">
            <p className="text-primary font-semibold">{friendProfile.display_name}</p>
            <p className="text-muted text-sm">@{friendProfile.username}</p>
            {friendProfile.bio && (
              <p className="text-secondary mt-1 text-sm">{friendProfile.bio}</p>
            )}
          </div>
          {hasValidUpi && friendProfile.upi_id && (
            <div className="flex flex-wrap items-center justify-center gap-2">
              <span className="chip font-mono text-[11px]">{friendProfile.upi_id}</span>
              <button
                type="button"
                onClick={() => void handleCopyUpiId()}
                className="chip min-h-8 cursor-pointer text-xs font-medium hover:border-[rgb(var(--color-accent)/0.4)]"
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
                    Copy UPI ID
                  </>
                )}
              </button>
            </div>
          )}
        </div>

        {/* Requirement D2: Reported payment banner */}
        {reportedNotice && (
          <div
            className="flex items-start gap-3 rounded-xl border border-[rgb(var(--color-pending)/0.3)] bg-[rgb(var(--color-pending)/0.08)] p-4"
            role="alert"
          >
            <AlertCircle
              size={20}
              className="mt-0.5 flex-shrink-0 text-[rgb(var(--color-pending))]"
              aria-hidden="true"
            />
            <div className="min-w-0 flex-1">
              <p className="text-primary text-sm font-semibold">Payment reported</p>
              <p className="text-secondary mt-0.5 text-xs">{reportedNotice}</p>
            </div>
            <button
              onClick={() => setReportedNotice(null)}
              className="btn-ghost rounded-full p-1 text-xs"
              aria-label="Dismiss payment notice"
            >
              <X size={14} />
            </button>
          </div>
        )}

        {/* Requirement D3: Incoming and Outgoing Pending Settlements */}
        {pendingSettlements.length > 0 && (
          <div className="space-y-2">
            <p className="section-title text-xs font-semibold tracking-wider text-[rgb(var(--color-pending))] uppercase">
              Pending Settlements ({pendingSettlements.length})
            </p>
            {pendingSettlements.map((s) => {
              const isPayer = s.payer_id === user?.id;
              const isRecipient = s.recipient_id === user?.id;
              const isLoadingAction = actionLoading === s.id;

              return (
                <div
                  key={s.id}
                  className="card space-y-3 border-l-4 border-l-[rgb(var(--color-pending))]"
                >
                  <div className="flex items-start justify-between gap-2">
                    <div>
                      <span className="badge-pending inline-flex items-center gap-1 text-[11px]">
                        <Clock size={12} /> Awaiting confirmation
                      </span>
                      <p className="text-primary mt-1 text-base font-bold tabular-nums">
                        {formatINR(s.amount_paise)}
                      </p>
                      <p className="text-muted text-xs">
                        {isPayer
                          ? `You reported paying ${friendProfile.display_name}.`
                          : `${friendProfile.display_name} reported paying you.`}
                      </p>
                      <p className="text-muted mt-0.5 text-[11px]">
                        Reported payments do not change confirmed balances until accepted.
                      </p>
                    </div>
                  </div>

                  {/* Actions */}
                  <div className="flex gap-2 pt-1">
                    {isRecipient && (
                      <>
                        <button
                          onClick={() => void handleRespondSettlement(s.id, 'confirm')}
                          disabled={isLoadingAction}
                          className="btn-primary flex-1 py-1.5 text-xs"
                        >
                          {isLoadingAction ? <Spinner size={14} /> : <Check size={14} />} Confirm
                          Receipt
                        </button>
                        <button
                          onClick={() => void handleRespondSettlement(s.id, 'reject')}
                          disabled={isLoadingAction}
                          className="btn-secondary flex-1 py-1.5 text-xs text-[rgb(var(--color-negative))]"
                        >
                          {isLoadingAction ? <Spinner size={14} /> : <X size={14} />} Not Received
                        </button>
                      </>
                    )}
                    {isPayer && (
                      <button
                        onClick={() => void handleCancelSettlement(s.id)}
                        disabled={isLoadingAction}
                        className="btn-secondary w-full py-1.5 text-xs"
                      >
                        {isLoadingAction ? <Spinner size={14} /> : <X size={14} />} Cancel payment
                        notice
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}

        {/* Confirmed Balance Card */}
        {balanceLoaded && (
          <div className="card text-center">
            <div className="text-muted mb-2 flex items-center justify-center gap-1 text-xs font-medium">
              <ShieldCheck size={14} className="text-[rgb(var(--color-positive))]" />
              <span>Confirmed Balance</span>
            </div>
            {netPaise !== 0 ? (
              <>
                <p className="text-muted mb-1 text-xs">
                  {netPaise > 0
                    ? `${friendProfile.display_name} needs to pay you`
                    : `You need to pay ${friendProfile.display_name}`}
                </p>
                <p
                  className={`text-2xl font-bold tabular-nums ${netPaise > 0 ? 'text-[rgb(var(--color-positive))]' : 'text-[rgb(var(--color-negative))]'}`}
                >
                  {formatINR(Math.abs(netPaise))}
                </p>
              </>
            ) : (
              <p className="text-sm font-medium text-[rgb(var(--color-positive))]">
                ✓ You are all settled up with {friendProfile.display_name}
              </p>
            )}
            <p className="text-muted mt-1.5 text-[11px]">
              Official ledger balance based on confirmed expenses and accepted settlements.
            </p>
          </div>
        )}

        {/* Requirement F: Transparent Balance Breakdown & Ledger Status */}
        {balanceLoaded && (pendingExpenses.length > 0 || pendingSettlements.length > 0) && (
          <div className="card space-y-3">
            <p className="text-muted text-xs font-semibold tracking-wider uppercase">
              In-Flight & Pending Breakdown
            </p>
            <div className="space-y-2 text-xs">
              {pendingExpenses.length > 0 && (
                <div className="flex items-center justify-between rounded-lg bg-[rgb(var(--color-pending)/0.06)] p-2.5">
                  <div className="flex items-center gap-2">
                    <AlertTriangle size={14} className="text-[rgb(var(--color-pending))]" />
                    <div>
                      <p className="text-primary font-medium">Expenses awaiting approval</p>
                      <p className="text-muted text-[11px]">
                        {pendingExpenses.length} {pendingExpenses.length === 1 ? 'item' : 'items'}{' '}
                        not yet applied to confirmed balance
                      </p>
                    </div>
                  </div>
                  <span className="font-semibold text-[rgb(var(--color-pending))] tabular-nums">
                    {formatINR(
                      pendingExpenses.reduce((sum, item) => sum + item.user_share_paise, 0)
                    )}
                  </span>
                </div>
              )}

              {pendingSettlements.length > 0 && (
                <div className="flex items-center justify-between rounded-lg bg-[rgb(var(--color-pending)/0.06)] p-2.5">
                  <div className="flex items-center gap-2">
                    <Clock size={14} className="text-[rgb(var(--color-pending))]" />
                    <div>
                      <p className="text-primary font-medium">Reported settlements</p>
                      <p className="text-muted text-[11px]">
                        {pendingSettlements.length}{' '}
                        {pendingSettlements.length === 1 ? 'item' : 'items'} awaiting confirmation
                      </p>
                    </div>
                  </div>
                  <span className="font-semibold text-[rgb(var(--color-pending))] tabular-nums">
                    {formatINR(
                      pendingSettlements.reduce((sum, item) => sum + item.amount_paise, 0)
                    )}
                  </span>
                </div>
              )}
            </div>
            <p className="text-muted text-[11px]">
              All pending items remain separate from your official ledger until confirmed by both
              parties.
            </p>
          </div>
        )}

        {/* Actions */}
        {balanceLoaded && netPaise !== 0 && !showSettle && (
          <div className="space-y-2">
            <div className="flex flex-wrap gap-2">
              {netPaise < 0 && (
                <button
                  type="button"
                  onClick={() => openSettleSheet()}
                  className="btn-secondary min-w-[130px] flex-1"
                >
                  <Handshake size={16} aria-hidden="true" /> Settle up
                </button>
              )}
              {upiLink && (
                <a
                  href={upiLink}
                  className="btn-primary min-w-[130px] flex-1 text-center"
                  rel="noopener noreferrer"
                  aria-label={`Pay ${friendProfile.display_name} via UPI`}
                >
                  <ExternalLink size={16} aria-hidden="true" /> Pay via UPI
                </a>
              )}
              {netPaise > 0 && (
                <div className="flex-1 space-y-2">
                  <div className="flex flex-col gap-2 rounded-lg border border-[rgb(var(--color-positive)/0.2)] bg-[rgb(var(--color-positive)/0.08)] p-3 text-center sm:flex-row sm:items-center sm:justify-between sm:text-left">
                    <p className="text-muted text-xs">
                      Ask {friendProfile.display_name} to pay you back
                    </p>
                    <button
                      type="button"
                      onClick={() => void handleSendReminder()}
                      disabled={sendingReminder || reminderSent}
                      className="btn-primary min-h-9 px-3 py-1.5 text-xs"
                    >
                      {sendingReminder ? (
                        <Spinner size={14} />
                      ) : reminderSent ? (
                        <Check size={14} aria-hidden="true" />
                      ) : (
                        <Bell size={14} aria-hidden="true" />
                      )}
                      {sendingReminder
                        ? 'Sending…'
                        : reminderSent
                          ? 'Reminder sent'
                          : 'Send reminder'}
                    </button>
                  </div>
                  {reminderError && <ErrorMessage message={reminderError} />}
                </div>
              )}
            </div>
            {netPaise < 0 && upiLink && (
              <div className="flex gap-2">
                <button
                  type="button"
                  onClick={() => setShowUpiQr(true)}
                  className="btn-secondary flex-1 py-2 text-xs"
                >
                  <QrCode size={15} aria-hidden="true" /> Show UPI QR
                </button>
                <button
                  type="button"
                  onClick={() => openSettleSheet((outstandingPaise / 100).toFixed(2))}
                  className="btn-secondary flex-1 py-2 text-xs"
                >
                  <Check size={15} aria-hidden="true" /> I&apos;ve paid
                </button>
              </div>
            )}
          </div>
        )}

        {/* Shared Expenses history between you and this friend */}
        {balanceLoaded && sharedExpenses.length > 0 && (
          <div className="space-y-2.5">
            <div className="flex items-center justify-between gap-2">
              <p className="section-title">Shared Expenses ({filteredSharedExpenses.length})</p>
              <button
                type="button"
                onClick={handleExportCsv}
                className="btn-ghost min-h-8 px-2.5 py-1 text-xs"
                aria-label="Export shared expenses as CSV"
              >
                <Download size={14} aria-hidden="true" /> Export CSV
              </button>
            </div>
            <div className="relative">
              <Search
                size={14}
                className="text-muted absolute top-1/2 left-3 -translate-y-1/2"
                aria-hidden="true"
              />
              <input
                type="search"
                value={expenseQuery}
                onChange={(e) => setExpenseQuery(e.target.value)}
                placeholder="Filter shared expenses…"
                aria-label="Filter shared expenses"
                className="input py-2 pl-8 text-xs"
              />
            </div>
            <div className="card overflow-hidden p-0" role="list">
              {filteredSharedExpenses.length === 0 ? (
                <p className="text-muted p-4 text-center text-xs">
                  No shared expenses match "{expenseQuery}".
                </p>
              ) : (
                filteredSharedExpenses.map((exp) => (
                  <Link
                    key={exp.id}
                    to={`/expenses/${exp.id}`}
                    className="list-item"
                    role="listitem"
                  >
                    <div className="bg-tertiary flex h-9 w-9 flex-shrink-0 items-center justify-center rounded-lg">
                      <Receipt size={16} className="text-muted" aria-hidden="true" />
                    </div>
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2">
                        <p className="text-primary truncate text-sm font-medium">{exp.title}</p>
                        {exp.status === 'pending_approval' && (
                          <span className="badge-pending flex-shrink-0 text-[10px]">Pending</span>
                        )}
                        {exp.status === 'disputed' && (
                          <span className="badge-negative flex-shrink-0 text-[10px]">Disputed</span>
                        )}
                      </div>
                      <p className="text-muted text-xs">
                        {format(
                          parseLocalDate(exp.expense_date) ?? new Date(exp.expense_date),
                          'MMM d, yyyy'
                        )}
                        {exp.user_paid_paise > 0
                          ? ` • You paid ${formatINR(exp.user_paid_paise)}`
                          : exp.user_share_paise > 0
                            ? ` • Your share ${formatINR(exp.user_share_paise)}`
                            : ''}
                      </p>
                    </div>
                    <p className="text-primary flex-shrink-0 text-sm font-semibold tabular-nums">
                      {formatINR(exp.amount_paise)}
                    </p>
                  </Link>
                ))
              )}
            </div>
            {hasMoreExpenses && (
              <button
                type="button"
                disabled={loadingMoreExpenses}
                onClick={() => {
                  const nextLimit = expenseScanLimit + FRIEND_EXPENSE_SCAN_STEP;
                  setExpenseScanLimit(nextLimit);
                  setLoadingMoreExpenses(true);
                  void load(true, nextLimit);
                }}
                className="btn-secondary w-full text-xs"
              >
                {loadingMoreExpenses ? <Spinner size={14} /> : null}
                {loadingMoreExpenses ? 'Loading older expenses…' : 'Load older expenses'}
              </button>
            )}
          </div>
        )}

        {/* Settle up entry modal */}
        {showSettle && (
          <SheetDialog
            title={`Settle up with ${friendProfile.display_name}`}
            onClose={() => {
              setShowSettle(false);
              setSettleAmount('');
              setSettleError(null);
              setSettlementKey('');
            }}
          >
            <div className="p-5">
              <div className="mb-4 flex items-start justify-between gap-3">
                <div>
                  <p className="text-xs font-medium tracking-[0.16em] text-[rgb(var(--color-pending))] uppercase">
                    Record payment
                  </p>
                  <h2 className="text-primary mt-1 text-xl font-semibold">Settle up</h2>
                </div>
                <button
                  onClick={() => {
                    setShowSettle(false);
                    setSettleAmount('');
                    setSettleError(null);
                    setSettlementKey('');
                  }}
                  className="btn-ghost rounded-full p-1.5"
                  aria-label="Close settlement form"
                >
                  <Plus size={18} className="rotate-45" aria-hidden="true" />
                </button>
              </div>

              <p className="text-secondary mb-4 text-sm">
                Record a payment sent to {friendProfile.display_name}. They must confirm receipt
                before your balance updates.
              </p>

              {upiLink && (
                <div className="mb-4 flex items-center justify-between gap-2 rounded-lg bg-[rgb(var(--color-pending)/0.08)] p-2.5">
                  <div className="flex min-w-0 items-center gap-2">
                    <AlertCircle
                      size={14}
                      className="flex-shrink-0 text-[rgb(var(--color-pending))]"
                      aria-hidden="true"
                    />
                    <p className="text-muted text-xs">
                      Pay via UPI and record the amount so {friendProfile.display_name} can confirm
                      receipt.
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      setShowSettle(false);
                      setShowUpiQr(true);
                    }}
                    className="flex-shrink-0 text-xs font-semibold text-[rgb(var(--color-accent))] hover:underline"
                  >
                    QR
                  </button>
                </div>
              )}

              {/* Quick amount chips */}
              {outstandingPaise > 0 && (
                <div className="mb-3 flex flex-wrap gap-2">
                  <button
                    type="button"
                    onClick={() => setSettleAmount((outstandingPaise / 100).toFixed(2))}
                    className="chip min-h-8 cursor-pointer text-xs font-medium hover:border-[rgb(var(--color-accent)/0.5)]"
                  >
                    Full balance ({formatINR(outstandingPaise)})
                  </button>
                  {halfOutstandingPaise > 0 && halfOutstandingPaise < outstandingPaise && (
                    <button
                      type="button"
                      onClick={() => setSettleAmount((halfOutstandingPaise / 100).toFixed(2))}
                      className="chip min-h-8 cursor-pointer text-xs font-medium hover:border-[rgb(var(--color-accent)/0.5)]"
                    >
                      Half ({formatINR(halfOutstandingPaise)})
                    </button>
                  )}
                </div>
              )}

              <div className="relative mb-4">
                <label htmlFor="settle-amount-input" className="sr-only">
                  Settlement amount in rupees
                </label>
                <span className="text-muted absolute top-1/2 left-3 -translate-y-1/2">₹</span>
                <input
                  id="settle-amount-input"
                  type="number"
                  inputMode="decimal"
                  value={settleAmount}
                  onChange={(e) => {
                    setSettleAmount(e.target.value);
                    setSettlementKey('');
                  }}
                  className="input pl-7"
                  placeholder={(Math.abs(netPaise) / 100).toFixed(2)}
                  aria-label="Settlement amount in rupees"
                  min="0.01"
                  step="0.01"
                />
              </div>

              {settleError && <ErrorMessage message={settleError} />}

              <div className="mt-4 flex gap-2">
                <button
                  onClick={() => {
                    setShowSettle(false);
                    setSettleAmount('');
                    setSettleError(null);
                    setSettlementKey('');
                  }}
                  className="btn-secondary flex-1"
                >
                  Cancel
                </button>
                <button onClick={handleOpenConfirm} className="btn-primary flex-1">
                  Continue
                </button>
              </div>
            </div>
          </SheetDialog>
        )}

        {/* UPI QR Code Modal */}
        {showUpiQr && upiLink && friendProfile.upi_id && (
          <SheetDialog
            title={`Pay ${friendProfile.display_name} via UPI`}
            onClose={() => setShowUpiQr(false)}
          >
            <div className="space-y-4 p-5 text-center">
              <div className="flex items-start justify-between gap-2 text-left">
                <div>
                  <p className="text-xs font-medium tracking-[0.16em] text-[rgb(var(--color-accent))] uppercase">
                    UPI Instant Pay
                  </p>
                  <h2 className="text-primary mt-1 text-lg font-semibold">
                    Pay {friendProfile.display_name}
                  </h2>
                </div>
                <button
                  type="button"
                  onClick={() => setShowUpiQr(false)}
                  className="btn-ghost rounded-full p-1.5"
                  aria-label="Close UPI QR code"
                >
                  <X size={18} aria-hidden="true" />
                </button>
              </div>

              <div className="mx-auto inline-flex rounded-2xl bg-white p-4 shadow-sm">
                <Suspense
                  fallback={
                    <div className="flex h-[184px] w-[184px] items-center justify-center">
                      <Spinner size={24} />
                    </div>
                  }
                >
                  <QRCode value={upiLink} size={184} />
                </Suspense>
              </div>

              <div>
                <p className="text-primary text-lg font-bold tabular-nums">
                  {formatINR(paiseToSettle)}
                </p>
                <p className="text-muted mt-0.5 font-mono text-xs">{friendProfile.upi_id}</p>
              </div>

              <div className="flex gap-2">
                <button
                  type="button"
                  onClick={() => void handleCopyUpiId()}
                  className="btn-secondary flex-1 text-xs"
                >
                  {upiCopied ? (
                    <>
                      <Check size={14} className="text-[rgb(var(--color-positive))]" />
                      Copied UPI ID
                    </>
                  ) : (
                    <>
                      <Copy size={14} aria-hidden="true" />
                      Copy UPI ID
                    </>
                  )}
                </button>
                <a
                  href={upiLink}
                  rel="noopener noreferrer"
                  className="btn-secondary flex-1 text-xs"
                >
                  <ExternalLink size={14} aria-hidden="true" />
                  Open UPI app
                </a>
              </div>

              <button
                type="button"
                onClick={() => {
                  setShowUpiQr(false);
                  openSettleSheet((paiseToSettle / 100).toFixed(2));
                }}
                className="btn-primary w-full text-sm"
              >
                <Check size={16} aria-hidden="true" />
                I&apos;ve paid — Record {formatINR(paiseToSettle)}
              </button>
            </div>
          </SheetDialog>
        )}

        {/* Requirement D1: Confirmation sheet/dialog */}
        {showConfirmDialog && (
          <SheetDialog title="Confirm payment details" onClose={() => setShowConfirmDialog(false)}>
            <div className="p-5">
              <div className="mb-4">
                <p className="text-xs font-medium tracking-[0.16em] text-[rgb(var(--color-pending))] uppercase">
                  Step 2 of 2 • Confirmation
                </p>
                <h3 className="text-primary mt-1 text-lg font-bold">Confirm payment details</h3>
              </div>

              <div className="space-y-3 rounded-xl border border-[rgb(var(--color-border))] bg-[rgb(var(--color-bg-secondary))] p-4">
                <div className="flex items-center justify-between">
                  <span className="text-muted text-sm">Paying</span>
                  <span className="text-primary font-semibold">{friendProfile.display_name}</span>
                </div>
                <div className="flex items-center justify-between border-t border-[rgb(var(--color-border))] pt-2.5">
                  <span className="text-muted text-sm">Amount</span>
                  <span className="text-primary text-base font-bold tabular-nums">
                    {formatINR(paiseToSettle)}
                  </span>
                </div>
              </div>

              <div className="mt-4 rounded-lg bg-[rgb(var(--color-pending)/0.08)] p-3">
                <p className="text-secondary text-xs leading-relaxed">
                  This will notify {friendProfile.display_name} to confirm receipt. Your balance
                  will update once they confirm.
                </p>
              </div>

              <div className="mt-5 flex gap-2">
                <button
                  type="button"
                  onClick={() => setShowConfirmDialog(false)}
                  disabled={settling}
                  className="btn-secondary flex-1"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  onClick={() => void handleConfirmAndSendNotice()}
                  disabled={settling}
                  className="btn-primary flex-1"
                >
                  {settling ? <Spinner size={16} /> : null} Confirm & Send Notice
                </button>
              </div>
            </div>
          </SheetDialog>
        )}

        {showUnfriendConfirm && (
          <SheetDialog
            title={`Remove ${friendProfile.display_name}?`}
            role="alertdialog"
            onClose={() => {
              if (!unfriending) setShowUnfriendConfirm(false);
            }}
          >
            <div className="space-y-4 p-5">
              <h2 className="text-primary text-lg font-bold">
                Remove {friendProfile.display_name}?
              </h2>
              <p className="text-secondary text-sm leading-relaxed">
                You can remove this friend once all shared balances and pending settlements are
                settled to ₹0.00. Historical expenses remain intact.
              </p>
              {unfriendError && <ErrorMessage message={unfriendError} />}
              <div className="flex gap-2">
                <button
                  type="button"
                  disabled={unfriending}
                  onClick={() => setShowUnfriendConfirm(false)}
                  className="btn-secondary flex-1"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  disabled={unfriending}
                  onClick={() => void handleUnfriend()}
                  className="btn-danger flex-1"
                >
                  {unfriending ? <Spinner size={16} /> : null}
                  Remove friend
                </button>
              </div>
            </div>
          </SheetDialog>
        )}

        <button
          onClick={() => navigate(`/expenses/new?friendId=${friendId}`)}
          className="btn-primary w-full"
          aria-label={`Add an expense with ${friendProfile.display_name}`}
        >
          <Plus size={18} aria-hidden="true" /> Add expense with {friendProfile.display_name}
        </button>
      </div>
    </div>
  );
}
