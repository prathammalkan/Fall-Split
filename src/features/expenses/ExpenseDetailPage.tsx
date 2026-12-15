import { useCallback, useEffect, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { Check, Copy, Edit2, Share2, Trash2, Users } from 'lucide-react';
import { useAuth } from '../auth/AuthContext';
import { PageHeader } from '../../app/PageHeader';
import { ROUTES } from '../../app/routes';
import { Avatar } from '../../components/ui/Avatar';
import { CategoryBadge } from '../../components/ui/CategoryIcon';
import { ErrorMessage } from '../../components/ui/ErrorMessage';
import { SheetDialog } from '../../components/ui/SheetDialog';
import { Spinner } from '../../components/ui/Spinner';
import { copyTextToClipboard } from '../../lib/clipboard';
import { formatDate } from '../../lib/date';
import { toSafeErrorMessage } from '../../lib/errorMessages';
import { formatINR } from '../../lib/formatINR';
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
  enqueueOfflineMutation,
  isOfflineNetworkError,
  removeOfflineMutation,
} from '../../lib/offlineSyncQueue';
import { shareLinkOrText } from '../../lib/platform';
import { db, supabase } from '../../lib/supabase';
import type { CoreSplitMethod, Profile } from '../../types';

interface ExpenseDetailRow {
  id: string;
  title: string;
  amount_paise: number;
  split_method: string;
  expense_date: string;
  category: string | null;
  notes: string | null;
  creator_id: string;
  group_id: string | null;
  group?: { id: string; name: string } | { id: string; name: string }[] | null;
  expense_payers: Array<{
    user_id: string;
    amount_paise: number;
    profile?: Pick<Profile, 'id' | 'display_name' | 'avatar_url'> | null;
  }>;
  expense_shares: Array<{
    user_id: string;
    amount_paise: number;
    percentage: number | null;
    share_weight: number | null;
    profile?: Pick<Profile, 'id' | 'display_name' | 'avatar_url'> | null;
  }>;
}

/**
 * Clean read view of a single expense with Split Again, Edit, and owner Delete controls.
 */
export function ExpenseDetailPage() {
  const { expenseId } = useParams<{ expenseId: string }>();
  const { user } = useAuth();
  const navigate = useNavigate();

  const [expense, setExpense] = useState<ExpenseDetailRow | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [showDeleteConfirm, setShowDeleteConfirm] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [summaryCopied, setSummaryCopied] = useState(false);

  const load = useCallback(async () => {
    if (!expenseId) return;
    const detailKey = CacheKey?.expenseDetail?.(expenseId) ?? `expense:${expenseId}`;
    const cached = user
      ? readCache<ExpenseDetailRow>(user.id, detailKey, STALE_TTL_MS)
      : { data: null, isStale: true };
    if (cached.data) {
      setExpense(cached.data);
      setLoading(false);
      if (
        expenseId.startsWith('offline_') ||
        !cached.isStale ||
        (typeof navigator !== 'undefined' && navigator.onLine === false)
      ) {
        return;
      }
    } else {
      setLoading(true);
    }

    if (expenseId.startsWith('offline_')) {
      if (!cached.data) {
        setError('Queued offline expense could not be found on this device.');
      }
      setLoading(false);
      return;
    }

    setError(null);
    try {
      const { data, error: loadErr } = await supabase
        .from('expenses')
        .select(
          'id, title, amount_paise, split_method, expense_date, category, notes, creator_id, group_id, group:groups(id, name), expense_payers(user_id, amount_paise, profile:user_id(id, display_name, avatar_url)), expense_shares(user_id, amount_paise, percentage, share_weight, profile:user_id(id, display_name, avatar_url))'
        )
        .eq('id', expenseId)
        .is('deleted_at', null)
        .in('status', ['active', 'confirmed'])
        .single();

      if (loadErr || !data) {
        if (!cached.data) setError('Expense not found or has been deleted.');
        return;
      }
      const resolved = data as unknown as ExpenseDetailRow;
      setExpense(resolved);
      if (user) {
        writeCache(user.id, detailKey, resolved);
      }
    } catch {
      if (!cached.data) {
        setError('Could not load expense details. Please try again.');
      }
    } finally {
      setLoading(false);
    }
  }, [expenseId, user]);

  useEffect(() => {
    void load();
  }, [load]);

  const handleDelete = async () => {
    if (!expense || !user || deleting) return;
    setDeleting(true);
    setDeleteError(null);
    const detailKey = CacheKey?.expenseDetail?.(expense.id) ?? `expense:${expense.id}`;
    const markStaleOfflineSafe = markLedgerCachesStale ?? invalidateLedgerCaches;

    const finishDelete = () => {
      invalidateCache?.(user.id, detailKey);
      markStaleOfflineSafe(user.id);
      window.dispatchEvent(new CustomEvent('fs:ledger-updated'));
      navigate(expense.group_id ? ROUTES.groupDetail(expense.group_id) : ROUTES.activity, {
        replace: true,
      });
    };

    try {
      if (expense.id.startsWith('offline_')) {
        await removeOfflineMutation(user.id, expense.id);
        finishDelete();
        return;
      }
      if (typeof navigator !== 'undefined' && navigator.onLine === false) {
        await enqueueOfflineMutation(
          user.id,
          'delete_expense',
          { p_expense_id: expense.id },
          { title: expense.title }
        );
        finishDelete();
        return;
      }

      const { error: rpcErr } = await db.rpc('delete_expense', { p_expense_id: expense.id });
      if (rpcErr) {
        if (isOfflineNetworkError(rpcErr)) {
          await enqueueOfflineMutation(
            user.id,
            'delete_expense',
            { p_expense_id: expense.id },
            { title: expense.title }
          );
          finishDelete();
          return;
        }
        setDeleteError(toSafeErrorMessage(rpcErr, 'Could not delete expense.'));
        return;
      }
      invalidateLedgerCaches(user.id);
      window.dispatchEvent(new CustomEvent('fs:ledger-updated'));
      navigate(expense.group_id ? ROUTES.groupDetail(expense.group_id) : ROUTES.activity, {
        replace: true,
      });
    } catch (err) {
      if (isOfflineNetworkError(err)) {
        await enqueueOfflineMutation(
          user.id,
          'delete_expense',
          { p_expense_id: expense.id },
          { title: expense.title }
        );
        finishDelete();
        return;
      }
      setDeleteError(toSafeErrorMessage(err, 'Could not delete expense. Please try again.'));
    } finally {
      setDeleting(false);
    }
  };

  const handleShareSummary = async () => {
    if (!expense) return;
    const paidLine = (expense.expense_payers ?? [])
      .map(
        (p) =>
          `${p.user_id === user?.id ? 'You' : (p.profile?.display_name ?? 'Member')} paid ${formatINR(p.amount_paise)}`
      )
      .join(', ');
    const shareLines = (expense.expense_shares ?? [])
      .map(
        (s) =>
          `- ${s.user_id === user?.id ? 'You' : (s.profile?.display_name ?? 'Member')}: ${formatINR(s.amount_paise)}`
      )
      .join('\n');
    const summaryText = `${expense.title} · ${formatINR(expense.amount_paise)} (${formatDate(expense.expense_date, true)})\n${paidLine}\nShares:\n${shareLines}`;

    const outcome = await shareLinkOrText({
      title: `${expense.title} · Fall Split`,
      text: summaryText,
    });
    if (outcome === 'unavailable') {
      const copied = await copyTextToClipboard(summaryText);
      if (copied) {
        setSummaryCopied(true);
        setTimeout(() => setSummaryCopied(false), 2000);
      }
    }
  };

  if (loading) {
    return (
      <div className="flex justify-center py-16">
        <Spinner size={28} />
      </div>
    );
  }

  if (error || !expense) {
    return (
      <div>
        <PageHeader title="Expense" back={ROUTES.activity} />
        <div className="page-content pt-4">
          <ErrorMessage message={error ?? 'Not found'} />
        </div>
      </div>
    );
  }

  const isOwner = expense.creator_id === user?.id;
  const groupObj = Array.isArray(expense.group) ? expense.group[0] : expense.group;

  const duplicateSplitMethod: CoreSplitMethod =
    expense.split_method === 'percentage' || expense.split_method === 'shares'
      ? expense.split_method
      : expense.split_method === 'unequal' || expense.split_method === 'manual'
        ? 'unequal'
        : 'equal';

  return (
    <div>
      <PageHeader
        title="Expense"
        back={groupObj ? ROUTES.groupDetail(groupObj.id) : ROUTES.activity}
        actions={
          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={() => void handleShareSummary()}
              className="btn-ghost min-h-9 rounded-full p-2"
              aria-label="Share expense summary"
              title={summaryCopied ? 'Copied summary' : 'Share summary'}
            >
              {summaryCopied ? (
                <Check size={17} className="text-[rgb(var(--color-positive))]" />
              ) : (
                <Share2 size={17} />
              )}
            </button>
            {isOwner && !expense.id.startsWith('offline_') && (
              <Link
                to={ROUTES.editExpense(expense.id)}
                className="btn-ghost min-h-9 rounded-full p-2"
                aria-label="Edit expense"
              >
                <Edit2 size={17} />
              </Link>
            )}
            {isOwner && (
              <button
                type="button"
                onClick={() => {
                  setDeleteError(null);
                  setShowDeleteConfirm(true);
                }}
                className="btn-ghost min-h-9 rounded-full p-2 text-[rgb(var(--color-negative))]"
                aria-label="Delete expense"
              >
                <Trash2 size={17} />
              </button>
            )}
          </div>
        }
      />

      <div className="page-content space-y-5 pt-4">
        {/* Hero */}
        <section className="card-elevated space-y-3 text-center">
          <div className="flex justify-center">
            <CategoryBadge category={expense.category} size={52} />
          </div>
          <div>
            <h2 className="text-primary text-lg font-semibold">{expense.title}</h2>
            <p className="text-primary mt-1 text-3xl font-bold tabular-nums">
              {formatINR(expense.amount_paise)}
            </p>
            <p className="text-muted mt-1 text-xs">
              {formatDate(expense.expense_date, true)} · Split {expense.split_method}
            </p>
          </div>

          {groupObj && (
            <div className="flex justify-center">
              <Link
                to={ROUTES.groupDetail(groupObj.id)}
                className="chip text-xs font-medium text-[rgb(var(--color-accent))]"
              >
                <Users size={12} aria-hidden="true" />
                {groupObj.name}
              </Link>
            </div>
          )}

          {expense.notes && (
            <p className="text-secondary border-t border-[rgb(var(--color-border)/0.7)] pt-3 text-xs">
              {expense.notes}
            </p>
          )}
        </section>

        {/* Paid by */}
        <section aria-labelledby="paid-by-heading">
          <h3 id="paid-by-heading" className="section-label">
            Paid by
          </h3>
          <div className="card-grouped divide-y divide-[rgb(var(--color-border)/0.7)]">
            {expense.expense_payers.map((payer) => {
              const isMe = payer.user_id === user?.id;
              const name = isMe ? 'You' : (payer.profile?.display_name ?? 'Member');
              return (
                <div
                  key={payer.user_id}
                  className="flex items-center justify-between gap-3 px-4 py-3"
                >
                  <div className="flex items-center gap-3">
                    <Avatar src={payer.profile?.avatar_url} name={name} size={34} />
                    <span className="text-primary text-sm font-medium">{name}</span>
                  </div>
                  <span className="text-positive text-sm font-semibold tabular-nums">
                    {formatINR(payer.amount_paise)}
                  </span>
                </div>
              );
            })}
          </div>
        </section>

        {/* Split breakdown */}
        <section aria-labelledby="shares-heading">
          <h3 id="shares-heading" className="section-label">
            Split breakdown
          </h3>
          <div className="card-grouped divide-y divide-[rgb(var(--color-border)/0.7)]">
            {expense.expense_shares.map((share) => {
              const isMe = share.user_id === user?.id;
              const name = isMe ? 'You' : (share.profile?.display_name ?? 'Member');
              return (
                <div
                  key={share.user_id}
                  className="flex items-center justify-between gap-3 px-4 py-3"
                >
                  <div className="flex items-center gap-3">
                    <Avatar src={share.profile?.avatar_url} name={name} size={34} />
                    <div>
                      <p className="text-primary text-sm font-medium">{name}</p>
                      {share.percentage !== null && share.percentage !== undefined && (
                        <p className="text-muted text-[11px]">{share.percentage}%</p>
                      )}
                      {share.share_weight !== null && share.share_weight !== undefined && (
                        <p className="text-muted text-[11px]">{share.share_weight}x share</p>
                      )}
                    </div>
                  </div>
                  <span className="text-primary text-sm font-semibold tabular-nums">
                    {formatINR(share.amount_paise)}
                  </span>
                </div>
              );
            })}
          </div>
        </section>

        {/* Actions */}
        <div className="flex gap-2.5">
          <button
            type="button"
            onClick={() =>
              navigate(ROUTES.newExpense, {
                state: {
                  duplicateFrom: {
                    title: expense.title,
                    amountStr: (expense.amount_paise / 100).toFixed(2),
                    category: expense.category ?? '',
                    notes: expense.notes ?? '',
                    groupId: expense.group_id,
                    splitMethod: duplicateSplitMethod,
                    participantIds: expense.expense_shares.map((s) => s.user_id),
                  },
                },
              })
            }
            className="btn-secondary flex-1"
          >
            <Copy size={15} aria-hidden="true" />
            Split again
          </button>
          {isOwner && (
            <Link to={ROUTES.editExpense(expense.id)} className="btn-primary flex-1">
              <Edit2 size={15} aria-hidden="true" />
              Edit
            </Link>
          )}
        </div>
      </div>

      {showDeleteConfirm && (
        <SheetDialog onClose={() => setShowDeleteConfirm(false)} title="Delete expense?">
          <div className="space-y-4">
            <p className="text-secondary text-xs">
              Balances with everyone in this bill will be updated immediately.
            </p>
            {deleteError && <ErrorMessage message={deleteError} />}
            <div className="flex gap-2.5">
              <button
                type="button"
                onClick={() => setShowDeleteConfirm(false)}
                className="btn-secondary flex-1"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={() => void handleDelete()}
                disabled={deleting}
                className="btn-destructive flex-1"
              >
                {deleting ? <Spinner size={16} /> : 'Delete expense'}
              </button>
            </div>
          </div>
        </SheetDialog>
      )}
    </div>
  );
}
