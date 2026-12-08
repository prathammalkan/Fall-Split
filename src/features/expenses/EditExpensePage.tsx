import { useEffect, useState } from 'react';
import { useParams } from 'react-router-dom';
import { useAuth } from '../auth/AuthContext';
import { PageHeader } from '../../app/PageHeader';
import { ROUTES } from '../../app/routes';
import { ErrorMessage } from '../../components/ui/ErrorMessage';
import { Spinner } from '../../components/ui/Spinner';
import { supabase } from '../../lib/supabase';
import type { CoreSplitMethod, Profile } from '../../types';
import { ExpenseForm, type ExpenseFormInitialValues } from './ExpenseForm';
import type { SplitParticipant } from './splitAllocation';

interface LoadedExpenseRow {
  id: string;
  title: string;
  amount_paise: number;
  expense_date: string;
  notes: string | null;
  category: string | null;
  group_id: string | null;
  split_method: string;
  updated_at: string;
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

function normalizeSplitMethod(raw: string): CoreSplitMethod {
  if (raw === 'percentage' || raw === 'shares') return raw;
  if (raw === 'unequal' || raw === 'manual') return 'unequal';
  return 'equal';
}

/**
 * Loads an existing owner expense and mounts ExpenseForm pre-populated for editing.
 */
export function EditExpensePage() {
  const { expenseId } = useParams<{ expenseId: string }>();
  const { user } = useAuth();

  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [initialValues, setInitialValues] = useState<ExpenseFormInitialValues | null>(null);
  const [participants, setParticipants] = useState<SplitParticipant[]>([]);
  const [groupMembersMap, setGroupMembersMap] = useState<Record<string, SplitParticipant[]>>({});

  useEffect(() => {
    if (!expenseId || !user) return;
    let active = true;

    const loadExpense = async () => {
      setLoading(true);
      setError(null);
      try {
        const { data: rawData, error: expErr } = await supabase
          .from('expenses')
          .select(
            'id, title, amount_paise, expense_date, notes, category, group_id, split_method, updated_at, expense_payers(user_id, amount_paise, profile:user_id(id, display_name, avatar_url)), expense_shares(user_id, amount_paise, percentage, share_weight, profile:user_id(id, display_name, avatar_url))'
          )
          .eq('id', expenseId)
          .eq('creator_id', user.id)
          .in('status', ['active', 'confirmed'])
          .is('deleted_at', null)
          .single();

        if (expErr || !rawData) {
          if (active) setError('Expense not found or you do not have permission to edit it.');
          return;
        }

        const expense = rawData as unknown as LoadedExpenseRow;
        const participantById = new Map<string, SplitParticipant>();

        for (const p of expense.expense_payers ?? []) {
          if (p.profile) {
            participantById.set(p.user_id, {
              userId: p.user_id,
              displayName: p.user_id === user.id ? 'You' : p.profile.display_name,
              avatarUrl: p.profile.avatar_url ?? null,
            });
          }
        }
        for (const s of expense.expense_shares ?? []) {
          if (s.profile) {
            participantById.set(s.user_id, {
              userId: s.user_id,
              displayName: s.user_id === user.id ? 'You' : s.profile.display_name,
              avatarUrl: s.profile.avatar_url ?? null,
            });
          }
        }

        // Load additional candidate participants (group members or friends)
        if (expense.group_id) {
          const { data: gmRows } = await supabase
            .from('group_members')
            .select(
              'user_id, profile:profiles!group_members_user_id_fkey(id, display_name, avatar_url)'
            )
            .eq('group_id', expense.group_id)
            .is('removed_at', null);

          for (const row of (gmRows ?? []) as unknown as Array<{
            user_id: string;
            profile?: Pick<Profile, 'id' | 'display_name' | 'avatar_url'> | null;
          }>) {
            if (row.profile && !participantById.has(row.user_id)) {
              participantById.set(row.user_id, {
                userId: row.user_id,
                displayName: row.user_id === user.id ? 'You' : row.profile.display_name,
                avatarUrl: row.profile.avatar_url ?? null,
              });
            }
          }
        } else {
          const { data: reqRows } = await supabase
            .from('friend_requests')
            .select('sender_id, receiver_id')
            .eq('status', 'accepted')
            .or(`sender_id.eq.${user.id},receiver_id.eq.${user.id}`);

          const friendIds = ((reqRows ?? []) as Array<{ sender_id: string; receiver_id: string }>)
            .map((r) => (r.sender_id === user.id ? r.receiver_id : r.sender_id))
            .filter(Boolean);

          if (friendIds.length > 0) {
            const { data: profRows } = await supabase
              .from('discoverable_profiles')
              .select('id, display_name, avatar_url')
              .in('id', friendIds);

            for (const prof of (profRows ?? []) as unknown as Array<
              Pick<Profile, 'id' | 'display_name' | 'avatar_url'>
            >) {
              if (!participantById.has(prof.id)) {
                participantById.set(prof.id, {
                  userId: prof.id,
                  displayName: prof.display_name,
                  avatarUrl: prof.avatar_url ?? null,
                });
              }
            }
          }
        }

        if (!active) return;

        const payerAmounts: Record<string, string> = {};
        for (const p of expense.expense_payers ?? []) {
          payerAmounts[p.user_id] = (p.amount_paise / 100).toFixed(2);
        }

        const unequalAmounts: Record<string, string> = {};
        const percentages: Record<string, string> = {};
        const shareWeights: Record<string, number> = {};
        for (const s of expense.expense_shares ?? []) {
          unequalAmounts[s.user_id] = (s.amount_paise / 100).toFixed(2);
          if (s.percentage !== null && s.percentage !== undefined) {
            percentages[s.user_id] = String(s.percentage);
          }
          if (s.share_weight !== null && s.share_weight !== undefined) {
            shareWeights[s.user_id] = s.share_weight;
          }
        }

        const allParticipants = Array.from(participantById.values());
        setParticipants(allParticipants);
        if (expense.group_id) {
          setGroupMembersMap({ [expense.group_id]: allParticipants });
        }

        setInitialValues({
          expenseId: expense.id,
          expectedUpdatedAt: expense.updated_at,
          title: expense.title,
          amountStr: (expense.amount_paise / 100).toFixed(2),
          expenseDate: expense.expense_date,
          category: expense.category ?? '',
          notes: expense.notes ?? '',
          groupId: expense.group_id,
          splitState: {
            method: normalizeSplitMethod(expense.split_method),
            participantIds: (expense.expense_shares ?? []).map((s) => s.user_id),
            multiPayerMode: (expense.expense_payers ?? []).length > 1,
            singlePayerId: expense.expense_payers?.[0]?.user_id ?? user.id,
            payerAmounts,
            unequalAmounts,
            percentages,
            shareWeights,
          },
        });
      } catch {
        if (active) setError('Could not load expense. Please try again.');
      } finally {
        if (active) setLoading(false);
      }
    };

    void loadExpense();
    return () => {
      active = false;
    };
  }, [expenseId, user]);

  if (loading) {
    return (
      <div>
        <PageHeader
          title="Edit Expense"
          back={expenseId ? ROUTES.expenseDetail(expenseId) : true}
        />
        <div className="flex justify-center py-16">
          <Spinner size={28} />
        </div>
      </div>
    );
  }

  if (error || !initialValues) {
    return (
      <div>
        <PageHeader title="Edit Expense" back={ROUTES.home} />
        <div className="page-content pt-4">
          <ErrorMessage message={error ?? 'Expense not found.'} />
        </div>
      </div>
    );
  }

  return (
    <ExpenseForm
      mode="edit"
      groups={[]}
      groupMembersMap={groupMembersMap}
      friends={participants}
      initialValues={initialValues}
      backTo={expenseId ? ROUTES.expenseDetail(expenseId) : ROUTES.home}
    />
  );
}
