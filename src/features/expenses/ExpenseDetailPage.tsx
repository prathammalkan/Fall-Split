import { useCallback, useEffect, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { Copy, Edit2, Trash2, Users } from 'lucide-react';
import { useAuth } from '../auth/AuthContext';
import { PageHeader } from '../../app/PageHeader';
import { ROUTES } from '../../app/routes';
import { Avatar } from '../../components/ui/Avatar';
import { CategoryBadge } from '../../components/ui/CategoryIcon';
import { ErrorMessage } from '../../components/ui/ErrorMessage';
import { SheetDialog } from '../../components/ui/SheetDialog';
import { Spinner } from '../../components/ui/Spinner';
import { formatDate } from '../../lib/date';
import { toSafeErrorMessage } from '../../lib/errorMessages';
import { formatINR } from '../../lib/formatINR';
import { invalidateLedgerCaches } from '../../lib/pageCache';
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

  const load = useCallback(async () => {
    if (!expenseId) return;
    setLoading(true);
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
        setError('Expense not found or has been deleted.');
        return;
      }
      setExpense(data as unknown as ExpenseDetailRow);
    } catch {
      setError('Could not load expense details. Please try again.');
    } finally {
      setLoading(false);
    }
  }, [expenseId]);

  useEffect(() => {
    void load();
  }, [load]);

  const handleDelete = async () => {
    if (!expense || !user || deleting) return;
    setDeleting(true);
    setDeleteError(null);
    try {
      const { error: rpcErr } = await db.rpc('delete_expense', { p_expense_id: expense.id });
      if (rpcErr) {
        setDeleteError(toSafeErrorMessage(rpcErr, 'Could not delete expense.'));
        return;
      }
      invalidateLedgerCaches(user.id);
      window.dispatchEvent(new CustomEvent('fs:ledger-updated'));
      navigate(expense.group_id ? ROUTES.groupDetail(expense.group_id) : ROUTES.activity, {
        replace: true,
      });
    } catch (err) {
      setDeleteError(toSafeErrorMessage(err, 'Could not delete expense. Please try again.'));
    } finally {
      setDeleting(false);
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
          isOwner ? (
            <div className="flex items-center gap-1">
              <Link
                to={ROUTES.editExpense(expense.id)}
                className="btn-ghost min-h-9 rounded-full p-2"
                aria-label="Edit expense"
              >
                <Edit2 size={17} />
              </Link>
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
            </div>
          ) : undefined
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
