import { useMemo, useRef, useState, type FormEvent } from 'react';
import { useNavigate } from 'react-router-dom';
import { Calendar, FileText, Tag } from 'lucide-react';
import { useAuth } from '../auth/AuthContext';
import { PageHeader } from '../../app/PageHeader';
import { ROUTES } from '../../app/routes';
import { ErrorMessage } from '../../components/ui/ErrorMessage';
import { Spinner } from '../../components/ui/Spinner';
import { CATEGORIES } from '../../lib/categories';
import { getLocalDateKey } from '../../lib/date';
import { toSafeErrorMessage } from '../../lib/errorMessages';
import { parseINR } from '../../lib/formatINR';
import { invalidateLedgerCaches } from '../../lib/pageCache';
import { triggerSuccessHaptic } from '../../lib/platform';
import { consumeRateLimit, formatRateLimitMessage, RATE_LIMITS } from '../../lib/rateLimiter';
import { validateMultiplePayers } from '../../lib/splits';
import { db } from '../../lib/supabase';
import type { Group } from '../../types';
import { SplitMethodEditor } from './SplitMethodEditor';
import {
  computeSplitAllocations,
  type SplitEditorState,
  type SplitParticipant,
} from './splitAllocation';

export const MAX_EXPENSE_PAISE = 100_000_000_000;

export interface ExpenseFormInitialValues {
  expenseId?: string;
  expectedUpdatedAt?: string;
  title: string;
  amountStr: string;
  expenseDate: string;
  category: string;
  notes: string;
  groupId: string | null;
  splitState: SplitEditorState;
}

interface ExpenseFormProps {
  mode: 'create' | 'edit';
  groups: Group[];
  groupMembersMap: Record<string, SplitParticipant[]>;
  friends: SplitParticipant[];
  initialValues: ExpenseFormInitialValues;
  backTo: string;
}

/**
 * Unified single-screen expense composer for creating and editing expenses.
 */
export function ExpenseForm({
  mode,
  groups,
  groupMembersMap,
  friends,
  initialValues,
  backTo,
}: ExpenseFormProps) {
  const { user, profile } = useAuth();
  const navigate = useNavigate();

  const [title, setTitle] = useState(initialValues.title);
  const [amountStr, setAmountStr] = useState(initialValues.amountStr);
  const [expenseDate, setExpenseDate] = useState(initialValues.expenseDate || getLocalDateKey());
  const [category, setCategory] = useState(initialValues.category);
  const [notes, setNotes] = useState(initialValues.notes);
  const [groupId, setGroupId] = useState<string | null>(initialValues.groupId);
  const [splitState, setSplitState] = useState<SplitEditorState>(initialValues.splitState);

  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const idempotencyKeyRef = useRef<string>(crypto.randomUUID());

  const selfParticipant = useMemo<SplitParticipant | null>(
    () =>
      user
        ? {
            userId: user.id,
            displayName: 'You',
            avatarUrl: profile?.avatar_url ?? null,
          }
        : null,
    [profile?.avatar_url, user]
  );

  const participants = useMemo<SplitParticipant[]>(() => {
    const byId = new Map<string, SplitParticipant>();
    if (selfParticipant) byId.set(selfParticipant.userId, selfParticipant);

    const pool = groupId ? (groupMembersMap[groupId] ?? []) : friends;
    for (const member of pool) {
      if (user && member.userId === user.id) continue;
      byId.set(member.userId, member);
    }
    return Array.from(byId.values());
  }, [friends, groupId, groupMembersMap, selfParticipant, user]);

  const handleGroupChange = (nextGroupId: string | null) => {
    setGroupId(nextGroupId);
    if (!user) return;

    const nextPool = nextGroupId ? (groupMembersMap[nextGroupId] ?? []) : friends;
    const nextIds = nextGroupId
      ? Array.from(new Set([user.id, ...nextPool.map((p) => p.userId)]))
      : [user.id, ...(friends[0] ? [friends[0].userId] : [])];

    setSplitState((prev) => ({
      ...prev,
      participantIds: nextIds,
      singlePayerId: nextIds.includes(prev.singlePayerId) ? prev.singlePayerId : user.id,
    }));
  };

  const totalPaise = useMemo(() => parseINR(amountStr) ?? 0, [amountStr]);

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (!user || submitting) return;
    setError(null);

    if (!title.trim()) {
      setError('Enter a short title for this expense.');
      return;
    }

    const parsedPaise = parseINR(amountStr);
    if (!parsedPaise || parsedPaise <= 0 || parsedPaise > MAX_EXPENSE_PAISE) {
      setError(
        parsedPaise && parsedPaise > MAX_EXPENSE_PAISE
          ? 'Amount exceeds maximum limit.'
          : 'Enter a valid amount greater than zero.'
      );
      return;
    }

    const payers = splitState.multiPayerMode
      ? participants
          .map((p) => ({
            userId: p.userId,
            amountPaise: parseINR(splitState.payerAmounts[p.userId] ?? '0') ?? 0,
          }))
          .filter((p) => p.amountPaise > 0)
      : [{ userId: splitState.singlePayerId || user.id, amountPaise: parsedPaise }];

    try {
      validateMultiplePayers(parsedPaise, payers);
    } catch {
      setError('Payer amounts must be positive and match the total expense.');
      return;
    }

    const { shares, error: splitErr } = computeSplitAllocations(parsedPaise, splitState);
    if (!shares || splitErr) {
      setError(splitErr ?? 'Check participant split amounts.');
      return;
    }

    if (mode === 'create') {
      const limitResult = consumeRateLimit('expenseCreate', RATE_LIMITS.expenseCreate, user.id);
      if (!limitResult.allowed) {
        setError(formatRateLimitMessage('expenses', limitResult.retryAfterSeconds));
        return;
      }
    }

    setSubmitting(true);
    try {
      if (mode === 'create') {
        const { data: expenseId, error: rpcErr } = await db.rpc('create_expense_with_records', {
          p_expense: {
            title: title.trim(),
            amount_paise: parsedPaise,
            currency: 'INR',
            split_method: splitState.method,
            group_id: groupId,
            creator_id: user.id,
            expense_date: expenseDate,
            category: category || null,
            notes: notes.trim() || null,
            idempotency_key: idempotencyKeyRef.current,
          },
          p_payers: payers,
          p_shares: shares,
        });

        if (rpcErr || !expenseId) {
          setError(toSafeErrorMessage(rpcErr, 'Could not save expense. Please try again.'));
          return;
        }

        void triggerSuccessHaptic();
        invalidateLedgerCaches(user.id);
        window.dispatchEvent(new CustomEvent('fs:ledger-updated'));
        navigate(ROUTES.expenseDetail(expenseId), { replace: true });
      } else {
        const expenseId = initialValues.expenseId;
        if (!expenseId || !initialValues.expectedUpdatedAt) return;

        const { data: updatedId, error: rpcErr } = await db.rpc('update_expense_with_records', {
          p_expense_id: expenseId,
          p_expected_updated_at: initialValues.expectedUpdatedAt,
          p_title: title.trim(),
          p_amount_paise: parsedPaise,
          p_expense_date: expenseDate,
          p_notes: notes.trim() || null,
          p_category: category || null,
          p_split_method: splitState.method,
          p_payers: payers,
          p_shares: shares,
        });

        if (rpcErr || updatedId !== expenseId) {
          setError(
            rpcErr?.code === '40001'
              ? 'This expense was updated elsewhere. Reload and try again.'
              : toSafeErrorMessage(rpcErr, 'Could not save changes. Please try again.')
          );
          return;
        }

        void triggerSuccessHaptic();
        invalidateLedgerCaches(user.id);
        window.dispatchEvent(new CustomEvent('fs:ledger-updated'));
        navigate(ROUTES.expenseDetail(expenseId), { replace: true });
      }
    } catch (err) {
      setError(toSafeErrorMessage(err, 'Could not save expense. Check your connection.'));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div>
      <PageHeader title={mode === 'create' ? 'Add Expense' : 'Edit Expense'} back={backTo} />

      <form onSubmit={handleSubmit} className="page-content space-y-5 pt-4 pb-12">
        {error && <ErrorMessage message={error} />}

        {/* Hero amount */}
        <div className="card-elevated text-center">
          <label htmlFor="expense-amount-input" className="section-label !mb-2 !block text-center">
            Amount
          </label>
          <div className="relative mx-auto max-w-[220px]">
            <span className="text-muted pointer-events-none absolute top-1/2 left-4 -translate-y-1/2 text-2xl font-bold">
              ₹
            </span>
            <input
              id="expense-amount-input"
              type="text"
              inputMode="decimal"
              value={amountStr}
              onChange={(event) => setAmountStr(event.target.value)}
              placeholder="0.00"
              required
              autoFocus={mode === 'create'}
              className="input py-3 pr-4 pl-10 text-center text-3xl font-bold tabular-nums"
            />
          </div>
        </div>

        {/* Title */}
        <div>
          <label htmlFor="expense-title-input" className="field-label">
            Title
          </label>
          <input
            id="expense-title-input"
            type="text"
            value={title}
            onChange={(event) => setTitle(event.target.value)}
            maxLength={100}
            required
            placeholder="e.g. Dinner, Cab, Groceries"
            className="input"
          />
        </div>

        {/* Context / Group selector (create mode only) */}
        {mode === 'create' && groups.length > 0 && (
          <div>
            <span className="field-label">With</span>
            <div className="flex gap-2 overflow-x-auto pb-1">
              <button
                type="button"
                onClick={() => handleGroupChange(null)}
                className={`chip cursor-pointer text-xs font-medium whitespace-nowrap ${
                  groupId === null
                    ? 'border-[rgb(var(--color-accent))] bg-[rgb(var(--color-accent)/0.14)] text-[rgb(var(--color-accent))]'
                    : ''
                }`}
              >
                Friends (No group)
              </button>
              {groups.map((group) => (
                <button
                  key={group.id}
                  type="button"
                  onClick={() => handleGroupChange(group.id)}
                  className={`chip cursor-pointer text-xs font-medium whitespace-nowrap ${
                    groupId === group.id
                      ? 'border-[rgb(var(--color-accent))] bg-[rgb(var(--color-accent)/0.14)] text-[rgb(var(--color-accent))]'
                      : ''
                  }`}
                >
                  {group.name}
                </button>
              ))}
            </div>
          </div>
        )}

        {/* Payer + Split rules */}
        <SplitMethodEditor
          participants={participants}
          totalPaise={totalPaise}
          state={splitState}
          onChange={setSplitState}
        />

        {/* Date, category, notes */}
        <div className="space-y-3 border-t border-[rgb(var(--color-border))] pt-4">
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label htmlFor="expense-date-input" className="field-label flex items-center gap-1.5">
                <Calendar size={12} aria-hidden="true" /> Date
              </label>
              <input
                id="expense-date-input"
                type="date"
                value={expenseDate}
                onChange={(event) => setExpenseDate(event.target.value)}
                required
                className="input py-2 text-sm"
              />
            </div>

            <div>
              <label
                htmlFor="expense-category-select"
                className="field-label flex items-center gap-1.5"
              >
                <Tag size={12} aria-hidden="true" /> Category
              </label>
              <select
                id="expense-category-select"
                value={category}
                onChange={(event) => setCategory(event.target.value)}
                className="input py-2 text-sm capitalize"
              >
                <option value="">General</option>
                {CATEGORIES.map((cat) => (
                  <option key={cat} value={cat} className="capitalize">
                    {cat}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div>
            <label htmlFor="expense-notes-input" className="field-label flex items-center gap-1.5">
              <FileText size={12} aria-hidden="true" /> Notes
            </label>
            <input
              id="expense-notes-input"
              type="text"
              value={notes}
              onChange={(event) => setNotes(event.target.value)}
              maxLength={300}
              placeholder="Optional note"
              className="input text-sm"
            />
          </div>
        </div>

        <button type="submit" disabled={submitting} className="btn-primary w-full">
          {submitting ? <Spinner size={18} /> : mode === 'create' ? 'Save expense' : 'Save changes'}
        </button>
      </form>
    </div>
  );
}
