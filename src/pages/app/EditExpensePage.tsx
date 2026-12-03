import { useEffect, useState, useCallback, useMemo } from 'react';
import { useParams, useNavigate } from 'react-router-dom';
import { useAuth } from '../../context/AuthContext';
import { supabase, db } from '../../lib/supabase';
import { invalidateLedgerCaches } from '../../lib/pageCache';
import { evaluateAmountExpression, formatINR } from '../../lib/money';
import { PageHeader } from '../../components/layout/PageHeader';
import { Spinner } from '../../components/ui/Spinner';
import { ErrorMessage } from '../../components/ui/ErrorMessage';
import { AmountExpressionInput } from '../../components/ui/AmountExpressionInput';

const MAX_EXPENSE_PAISE = 100_000_000_000;

const CATEGORIES = [
  'Food & Drink',
  'Transport',
  'Accommodation',
  'Entertainment',
  'Shopping',
  'Utilities',
  'Healthcare',
  'Travel',
  'Other',
];

interface ExistingExpense {
  id: string;
  title: string;
  amount_paise: number;
  expense_date: string;
  notes: string | null;
  category: string | null;
  split_method: string;
  creator_id: string;
  status: string;
  updated_at: string;
  expense_payers: { user_id: string; amount_paise: number }[];
  expense_shares: {
    user_id: string;
    amount_paise: number;
    percentage: number | null;
    share_weight: number | null;
  }[];
}

export function EditExpensePage() {
  const { expenseId } = useParams<{ expenseId: string }>();
  const { user } = useAuth();
  const navigate = useNavigate();
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [original, setOriginal] = useState<ExistingExpense | null>(null);
  const [title, setTitle] = useState('');
  const [amountStr, setAmountStr] = useState('');
  const [expenseDate, setExpenseDate] = useState('');
  const [notes, setNotes] = useState('');
  const [category, setCategory] = useState('');

  const load = useCallback(async () => {
    if (!expenseId || !user) return;
    setLoading(true);
    setLoadError(null);
    try {
      const { data: rawData, error: loadErr } = await supabase
        .from('expenses')
        .select(
          '*, expense_payers (user_id, amount_paise), expense_shares (user_id, amount_paise, percentage, share_weight)'
        )
        .eq('id', expenseId)
        .eq('creator_id', user.id)
        .in('status', ['active', 'confirmed', 'pending_approval', 'disputed'])
        .single();
      if (loadErr) {
        setLoadError(
          loadErr.code === 'PGRST116'
            ? 'Expense not found or you cannot edit it.'
            : 'Expense could not be loaded. Please try again.'
        );
        return;
      }
      const data = rawData as unknown as ExistingExpense | null;
      if (!data) {
        setLoadError('Expense not found or you cannot edit it.');
        return;
      }
      setOriginal(data);
      setTitle(data.title);
      setAmountStr((data.amount_paise / 100).toFixed(2));
      setExpenseDate(data.expense_date);
      setNotes(data.notes ?? '');
      setCategory(data.category ?? '');
    } catch {
      setLoadError('Expense could not be loaded. Please try again.');
    } finally {
      setLoading(false);
    }
  }, [expenseId, user]);

  useEffect(() => {
    void load();
  }, [load]);

  const evaluatedAmount = useMemo(() => evaluateAmountExpression(amountStr), [amountStr]);

  const handleSave = async () => {
    if (!expenseId || !user || !original) return;
    setError(null);

    const newAmount = evaluatedAmount.paise;
    if (newAmount === null || newAmount <= 0 || newAmount > MAX_EXPENSE_PAISE) {
      setError(
        evaluatedAmount.error ??
          (newAmount !== null && newAmount > MAX_EXPENSE_PAISE
            ? 'Amount exceeds maximum allowed limit.'
            : 'Enter a valid amount.')
      );
      return;
    }
    if (!title.trim()) {
      setError('Enter a title.');
      return;
    }

    const amountChanged = newAmount !== original.amount_paise;
    const sharesExist = original.expense_shares.length > 0;

    // If amount changed and this is an equal split, recalculate shares automatically.
    // For other split methods, we cannot safely recalculate without participant input,
    // so we block the save and explain to the user.
    if (amountChanged && sharesExist && original.split_method !== 'equal') {
      setError(
        `The amount has changed but this expense uses a "${original.split_method}" split. ` +
          `To change the amount, please delete this expense and create a new one with the updated amounts ` +
          `so all participant shares are correctly recalculated.`
      );
      return;
    }

    if (amountChanged && newAmount < original.expense_payers.length) {
      setError('Updated total is too small to retain every payer.');
      return;
    }

    if (!navigator.onLine) {
      setError('Editing an existing expense requires an internet connection.');
      return;
    }

    setSaving(true);
    try {
      const { data: updatedExpenseId, error: updateError } = await db.rpc(
        'update_expense_with_records',
        {
          p_expense_id: expenseId,
          p_expected_updated_at: original.updated_at,
          p_title: title.trim(),
          p_amount_paise: newAmount,
          p_expense_date: expenseDate,
          p_notes: notes || null,
          p_category: category || null,
        }
      );

      if (updateError || updatedExpenseId !== expenseId) {
        setError(
          updateError?.code === '40001'
            ? 'This expense changed while you were editing it. Reload it and try again.'
            : 'Failed to save changes. The expense was not updated. Please try again.'
        );
        return;
      }

      invalidateLedgerCaches(user.id);
      navigate(`/expenses/${expenseId}`, { replace: true });
    } catch {
      setError('Failed to save changes. The expense was not updated. Please try again.');
    } finally {
      setSaving(false);
    }
  };

  if (loading)
    return (
      <div className="flex justify-center py-16">
        <Spinner size={32} />
      </div>
    );
  if (loadError)
    return (
      <div className="p-4">
        <ErrorMessage message={loadError} retry={() => void load()} />
      </div>
    );
  if (!original) return null;

  const newAmount = evaluatedAmount.paise ?? 0;
  const amountValid =
    evaluatedAmount.paise !== null && newAmount > 0 && newAmount <= MAX_EXPENSE_PAISE;
  const amountChanged = amountValid && newAmount !== original.amount_paise;
  const isNonEqualSplit = original.split_method !== 'equal' && original.expense_shares.length > 0;
  const isMultiPayer = original.expense_payers.length > 1;
  const hasOtherParticipants = original.expense_shares.some(
    (s) => s.user_id !== original.creator_id
  );
  const canSave = !isNonEqualSplit || !amountChanged;

  const participantCount = original.expense_shares.length;
  const equalBasePaise = participantCount > 0 ? Math.floor(newAmount / participantCount) : 0;
  const equalRemainder = participantCount > 0 ? newAmount % participantCount : 0;

  return (
    <div className="bg-app min-h-[100dvh]">
      <PageHeader title="Edit expense" back />
      <div className="page-content space-y-4 pt-4">
        {error && <ErrorMessage message={error} />}

        <div>
          <label htmlFor="edit-expense-amount" className="text-muted mb-1 block text-xs">
            Amount (₹)
          </label>
          <AmountExpressionInput
            id="edit-expense-amount"
            value={amountStr}
            onChange={setAmountStr}
            className="h-12 text-xl font-bold"
            placeholder="0.00"
          />
        </div>

        <div>
          <label className="text-muted mb-1 block text-xs">Title</label>
          <input
            type="text"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            className="input"
            maxLength={120}
          />
        </div>

        <div>
          <label className="text-muted mb-1 block text-xs">Date</label>
          <input
            type="date"
            value={expenseDate}
            onChange={(e) => setExpenseDate(e.target.value)}
            className="input"
          />
        </div>

        <div>
          <label className="text-muted mb-1 block text-xs">Category</label>
          <select value={category} onChange={(e) => setCategory(e.target.value)} className="input">
            <option value="">No category</option>
            {CATEGORIES.map((c) => (
              <option key={c} value={c}>
                {c}
              </option>
            ))}
          </select>
        </div>

        <div>
          <label className="text-muted mb-1 block text-xs">Notes</label>
          <textarea
            value={notes}
            onChange={(e) => setNotes(e.target.value)}
            className="input"
            rows={2}
            maxLength={500}
          />
        </div>

        {amountChanged && original.split_method === 'equal' && (
          <div className="rounded-lg border border-[rgb(var(--color-positive)/0.2)] bg-[rgb(var(--color-positive)/0.08)] p-3">
            <p className="text-xs text-[rgb(var(--color-positive))] tabular-nums">
              ✓ Amount changed — participant shares will be automatically recalculated using equal
              split ({participantCount} participant{participantCount !== 1 ? 's' : ''}). New share:{' '}
              {participantCount === 0
                ? '—'
                : equalRemainder === 0
                  ? `${formatINR(equalBasePaise)} each.`
                  : `${formatINR(equalBasePaise)}–${formatINR(equalBasePaise + 1)} each (${equalRemainder} get${equalRemainder === 1 ? 's' : ''} ${formatINR(equalBasePaise + 1)}).`}
            </p>
          </div>
        )}

        {isMultiPayer && (
          <div className="rounded-lg border border-[rgb(var(--color-pending)/0.3)] bg-[rgb(var(--color-pending)/0.08)] p-3">
            <p className="text-xs font-medium text-[rgb(var(--color-pending))]">
              {amountChanged
                ? `⚠ Multi-payer expense: changing the total will proportionally rescale all ${original.expense_payers.length} payers' contributions to ${formatINR(newAmount)}.`
                : `ℹ Multi-payer expense (${original.expense_payers.length} payers): payer contributions stay unchanged unless the total amount changes.`}
            </p>
          </div>
        )}

        {amountChanged && isNonEqualSplit && (
          <div className="rounded-lg border border-[rgb(var(--color-negative)/0.2)] bg-[rgb(var(--color-negative)/0.08)] p-3">
            <p className="text-xs text-[rgb(var(--color-negative))]">
              ⚠ This expense uses a "{original.split_method}" split. Changing the amount requires
              recreating the expense so all participant shares can be correctly recalculated. To
              keep this expense, restore the original amount ({formatINR(original.amount_paise)}).
            </p>
          </div>
        )}

        {hasOtherParticipants && (
          <div className="rounded-xl border border-[rgb(var(--color-pending)/0.3)] bg-[rgb(var(--color-pending)/0.08)] p-3">
            <p className="text-xs font-medium text-[rgb(var(--color-pending))]">
              ⚠ Approval Requirement: Saving changes will reset this expense to pending approval.
              All other participants will need to review and re-approve their shares before it
              affects confirmed balances.
            </p>
          </div>
        )}

        <button
          type="button"
          onClick={() => void handleSave()}
          className="btn-primary w-full"
          disabled={saving || !canSave}
        >
          {saving ? <Spinner size={18} /> : null}
          Save changes
        </button>
      </div>
    </div>
  );
}
