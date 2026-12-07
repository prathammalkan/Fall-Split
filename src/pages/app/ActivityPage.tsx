import { lazy, Suspense, useEffect, useState, useCallback, useMemo, useRef } from 'react';
import { Link } from 'react-router-dom';
import {
  Activity,
  Handshake,
  Download,
  Trash2,
  CheckSquare,
  Square,
  Search,
  X,
  BarChart3,
  Repeat,
  Pause,
  Play,
  ChevronDown,
  ChevronUp,
  RefreshCw,
  Edit3,
  SlidersHorizontal,
} from 'lucide-react';
import { useAuth } from '../../context/AuthContext';
import { supabase, db } from '../../lib/supabase';
import { readCache, writeCache, invalidateLedgerCaches, CacheKey } from '../../lib/pageCache';
import { toSafeErrorMessage } from '../../lib/errorMessages';
import { exportCsvDocument } from '../../lib/platform';
import { formatINR } from '../../lib/formatINR';
import { evaluateAmountExpression } from '../../lib/money';
import { CATEGORIES } from '../../lib/categories';
import { parseLocalDate } from '../../lib/date';
import { PageHeader } from '../../components/layout/PageHeader';
import { EmptyState } from '../../components/ui/EmptyState';
import { CategoryBadge } from '../../components/ui/CategoryIcon';
import { ErrorMessage } from '../../components/ui/ErrorMessage';
import { Spinner } from '../../components/ui/Spinner';
import { SheetDialog } from '../../components/ui/SheetDialog';
import { AmountExpressionInput } from '../../components/ui/AmountExpressionInput';
import { format } from 'date-fns';
import type { RecurringExpense, RecurringFrequency } from '../../types';

const SpendingInsights = lazy(() =>
  import('../../components/ui/SpendingInsights').then((m) => ({
    default: m.SpendingInsights,
  }))
);

type DateRangeFilter = 'all' | 'this_month' | 'last_30_days';

const RECURRING_FREQUENCIES: { value: RecurringFrequency; label: string }[] = [
  { value: 'weekly', label: 'Weekly' },
  { value: 'biweekly', label: 'Biweekly' },
  { value: 'monthly', label: 'Monthly' },
  { value: 'yearly', label: 'Yearly' },
];

interface ActivityItem {
  id: string;
  type: 'expense' | 'settlement';
  title: string;
  amountPaise: number;
  date: string;
  isPositive: boolean;
  category?: string | null;
  link?: string;
  isOwned?: boolean; // true if the current user is the creator of this expense
}

interface ExpenseJoinRow {
  expense_id: string;
  amount_paise: number;
  expenses: {
    id: string;
    title: string;
    amount_paise: number;
    expense_date: string;
    status: string;
    creator_id: string;
    category?: string | null;
  } | null;
}

interface SettlementRow {
  id: string;
  payer_id: string;
  recipient_id: string;
  amount_paise: number;
  status: string;
  created_at: string;
  notes: string | null;
}

const PAGE_SIZE = 50;

function getDbClient() {
  try {
    return db ?? null;
  } catch {
    return null;
  }
}

function hasDbRpc(): boolean {
  const client = getDbClient();
  return Boolean(client && typeof client.rpc === 'function');
}

function toTimestampMs(dateStr: string): number {
  const ms = Date.parse(dateStr);
  return Number.isNaN(ms) ? 0 : ms;
}

function matchesDateRange(dateStr: string, range: DateRangeFilter, now: Date): boolean {
  if (range === 'all') return true;
  const parsed = parseLocalDate(dateStr);
  if (!parsed) return false;
  if (range === 'this_month') {
    return parsed.getFullYear() === now.getFullYear() && parsed.getMonth() === now.getMonth();
  }
  const cutoff = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 30);
  return parsed.getTime() >= cutoff.getTime();
}

function formatFrequencyLabel(freq: RecurringExpense['frequency']): string {
  switch (freq) {
    case 'weekly':
      return 'Weekly';
    case 'biweekly':
      return 'Every 2 weeks';
    case 'monthly':
      return 'Monthly';
    case 'yearly':
      return 'Yearly';
  }
}

export function ActivityPage() {
  const { user } = useAuth();
  const [items, setItems] = useState<ActivityItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState<'all' | 'expenses' | 'settlements'>('all');
  const [categoryFilter, setCategoryFilter] = useState<string>('all');
  const [dateRange, setDateRange] = useState<DateRangeFilter>('all');
  const [showInsights, setShowInsights] = useState(false);
  const [showMoreTools, setShowMoreTools] = useState(false);
  const [localSearch, setLocalSearch] = useState('');
  const [limit, setLimit] = useState(PAGE_SIZE);
  const [hasMore, setHasMore] = useState(false);
  const [filterReferenceDate] = useState(() => new Date());

  // Recurring bills state
  const [recurringBills, setRecurringBills] = useState<RecurringExpense[]>([]);
  const [showRecurring, setShowRecurring] = useState(false);
  const [recurringLoading, setRecurringLoading] = useState(false);
  const [recurringError, setRecurringError] = useState<string | null>(null);
  const [recurringStatus, setRecurringStatus] = useState<string | null>(null);
  const [processingDue, setProcessingDue] = useState(false);
  const [togglingRecurringId, setTogglingRecurringId] = useState<string | null>(null);
  const [deletingRecurringId, setDeletingRecurringId] = useState<string | null>(null);
  const [editingRecurring, setEditingRecurring] = useState<RecurringExpense | null>(null);
  const [editRecurringTitle, setEditRecurringTitle] = useState('');
  const [editRecurringAmountStr, setEditRecurringAmountStr] = useState('');
  const [editRecurringFrequency, setEditRecurringFrequency] =
    useState<RecurringFrequency>('monthly');
  const [editRecurringNextDate, setEditRecurringNextDate] = useState('');
  const [editRecurringCategory, setEditRecurringCategory] = useState('');
  const [editRecurringNotes, setEditRecurringNotes] = useState('');
  const [editRecurringSaving, setEditRecurringSaving] = useState(false);
  const [editRecurringError, setEditRecurringError] = useState<string | null>(null);
  const processedDueOnMountRef = useRef(false);

  // Bulk delete state
  const [selectMode, setSelectMode] = useState(false);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [showDeleteConfirm, setShowDeleteConfirm] = useState(false);
  const [bulkDeleting, setBulkDeleting] = useState(false);
  const [bulkDeleteError, setBulkDeleteError] = useState<string | null>(null);
  const [bulkDeleteResult, setBulkDeleteResult] = useState<{
    deleted: number;
    skipped: number;
  } | null>(null);

  const load = useCallback(
    async (currentLimit = PAGE_SIZE, forceRefresh = false) => {
      if (!user) return;
      const userId = user.id;
      const isInitialLoad = currentLimit === PAGE_SIZE;
      const cached = isInitialLoad
        ? readCache<ActivityItem[]>(userId, CacheKey.activityFeed)
        : { data: null, isStale: true };

      if (isInitialLoad) {
        if (cached.data !== null) {
          setItems(cached.data);
          setLoading(false);
          if (!cached.isStale && !forceRefresh) {
            return;
          }
          setRefreshing(true);
        } else {
          setLoading(true);
        }
        setLoadingMore(false);
      } else {
        setLoadingMore(true);
      }
      setError(null);
      try {
        const activityItems: ActivityItem[] = [];

        // Load expenses and settlements in parallel (bounded to currentLimit per query)
        const [paidExpensesResult, shareExpensesResult, settlementsResult] = await Promise.all([
          supabase
            .from('expense_payers')
            .select(
              'expense_id, amount_paise, expenses (id, title, amount_paise, expense_date, status, creator_id, category)'
            )
            .eq('user_id', user.id)
            .order('expense_date', { referencedTable: 'expenses', ascending: false })
            .limit(currentLimit),
          supabase
            .from('expense_shares')
            .select(
              'expense_id, amount_paise, expenses (id, title, amount_paise, expense_date, status, creator_id, category)'
            )
            .eq('user_id', user.id)
            .order('expense_date', { referencedTable: 'expenses', ascending: false })
            .limit(currentLimit),
          supabase
            .from('settlements')
            .select('id, payer_id, recipient_id, amount_paise, status, created_at, notes')
            .or(`payer_id.eq.${user.id},recipient_id.eq.${user.id}`)
            .in('status', ['confirmed', 'proposed', 'pending'])
            .order('created_at', { ascending: false })
            .limit(currentLimit),
        ]);

        if (paidExpensesResult.error || shareExpensesResult.error || settlementsResult.error) {
          if (cached.data === null) {
            setError('Activity could not be loaded. Please try again.');
            setItems([]);
          }
          return;
        }

        const { data: paidExpensesRaw } = paidExpensesResult;
        const { data: shareExpensesRaw } = shareExpensesResult;
        const { data: settlementsRaw } = settlementsResult;

        const paidExpenses = (paidExpensesRaw ?? []) as unknown as ExpenseJoinRow[];
        const shareExpenses = (shareExpensesRaw ?? []) as unknown as ExpenseJoinRow[];

        // Build set of expenses where user is a payer (positive — they covered money)
        const paidExpenseIds = new Set<string>(paidExpenses.map((r) => r.expense_id));

        // Ensure related payer records are not omitted because independent queries have separate limits
        const missingPayerCheckIds = Array.from(
          new Set(shareExpenses.map((r) => r.expense_id).filter((id) => !paidExpenseIds.has(id)))
        );
        if (missingPayerCheckIds.length > 0) {
          const { data: additionalPayers } = await supabase
            .from('expense_payers')
            .select('expense_id')
            .eq('user_id', user.id)
            .in('expense_id', missingPayerCheckIds);
          if (additionalPayers) {
            for (const p of additionalPayers as { expense_id: string }[]) {
              paidExpenseIds.add(p.expense_id);
            }
          }
        }

        const expenseIds = new Set<string>();
        for (const row of [...paidExpenses, ...shareExpenses]) {
          const exp = row.expenses;
          if (
            !exp ||
            (exp.status !== 'active' && exp.status !== 'confirmed') ||
            expenseIds.has(exp.id)
          )
            continue;
          expenseIds.add(exp.id);
          activityItems.push({
            id: exp.id,
            type: 'expense',
            title: exp.title,
            amountPaise: exp.amount_paise,
            date: exp.expense_date,
            // Positive (green) = user paid for this expense (covered costs for others)
            // Negative (red) = user only owes a share but didn't pay
            isPositive: paidExpenseIds.has(exp.id),
            category: exp.category ?? null,
            link: `/expenses/${exp.id}`,
            isOwned: exp.creator_id === user.id,
          });
        }

        const settlements = (settlementsRaw ?? []) as unknown as SettlementRow[];

        for (const s of settlements) {
          const isPayer = s.payer_id === user.id;
          activityItems.push({
            id: s.id,
            type: 'settlement',
            title: isPayer ? 'You paid' : 'Payment received',
            amountPaise: s.amount_paise,
            date: s.created_at,
            isPositive: !isPayer,
            link: `/settlements`,
          });
        }

        // Check if any bounded query reached the current limit, indicating older records exist
        const isPartial =
          (paidExpensesRaw?.length ?? 0) >= currentLimit ||
          (shareExpensesRaw?.length ?? 0) >= currentLimit ||
          (settlementsRaw?.length ?? 0) >= currentLimit;
        setHasMore(isPartial);

        // Sort by date desc (most recent first, expenses tie-break after settlements on same day)
        activityItems.sort((a, b) => {
          const diff = toTimestampMs(b.date) - toTimestampMs(a.date);
          if (diff !== 0) return diff;
          if (a.type !== b.type) return a.type === 'settlement' ? -1 : 1;
          return b.id.localeCompare(a.id);
        });
        setItems(activityItems);
        // Cache the first page for instant display on re-visit
        if (currentLimit === PAGE_SIZE) {
          writeCache(userId, CacheKey.activityFeed, activityItems);
        }
      } catch {
        if (cached.data === null) {
          setError('Activity could not be loaded. Please try again.');
          setItems([]);
        }
      } finally {
        setLoading(false);
        setLoadingMore(false);
        setRefreshing(false);
      }
    },
    [user]
  );

  const loadRecurring = useCallback(async () => {
    if (!user) return;
    const client = getDbClient();
    if (!client || typeof client.from !== 'function') return;
    setRecurringLoading(true);
    setRecurringError(null);
    try {
      const query = client.from('recurring_expenses');
      if (!query || typeof query.select !== 'function') return;
      const { data, error: fetchError } = await query
        .select('*')
        .eq('creator_id', user.id)
        .order('active', { ascending: false })
        .order('next_run_date', { ascending: true });
      if (fetchError) {
        setRecurringError(toSafeErrorMessage(fetchError, 'Could not load recurring bills.'));
        return;
      }
      setRecurringBills((data ?? []) as RecurringExpense[]);
    } catch (err) {
      setRecurringError(toSafeErrorMessage(err, 'Could not load recurring bills.'));
    } finally {
      setRecurringLoading(false);
    }
  }, [user]);

  useEffect(() => {
    let active = true;
    const timer = setTimeout(() => {
      if (!active) return;
      void load(PAGE_SIZE);
      void loadRecurring();
    }, 0);
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [load, loadRecurring]);

  useEffect(() => {
    if (!user || processedDueOnMountRef.current) return;
    if (typeof navigator !== 'undefined' && !navigator.onLine) return;
    const client = getDbClient();
    if (!client || typeof client.rpc !== 'function') return;
    processedDueOnMountRef.current = true;

    void (async () => {
      try {
        const { data } = await client.rpc('process_due_recurring_expenses');
        if (typeof data === 'number' && data > 0) {
          invalidateLedgerCaches(user.id);
          void load(PAGE_SIZE, true);
          void loadRecurring();
        }
      } catch {
        // Non-critical background trigger; user can manually process from Recurring Bills
      }
    })();
  }, [user, load, loadRecurring]);

  const handleProcessDueNow = async () => {
    const client = getDbClient();
    if (!user || processingDue || !client || typeof client.rpc !== 'function') return;
    setProcessingDue(true);
    setRecurringError(null);
    setRecurringStatus(null);
    try {
      const { data, error: rpcError } = await client.rpc('process_due_recurring_expenses');
      if (rpcError) {
        setRecurringError(toSafeErrorMessage(rpcError, 'Could not process due recurring bills.'));
        return;
      }
      const createdCount = typeof data === 'number' ? data : 0;
      if (createdCount > 0) {
        setRecurringStatus(
          `Processed ${createdCount} due recurring expense${createdCount === 1 ? '' : 's'}.`
        );
        invalidateLedgerCaches(user.id);
        setLimit(PAGE_SIZE);
        void load(PAGE_SIZE, true);
      } else {
        setRecurringStatus('No due recurring bills right now.');
      }
      void loadRecurring();
    } catch (err) {
      setRecurringError(toSafeErrorMessage(err, 'Could not process due recurring bills.'));
    } finally {
      setProcessingDue(false);
    }
  };

  const handleToggleRecurringActive = async (bill: RecurringExpense) => {
    const client = getDbClient();
    if (!user || togglingRecurringId || !client || typeof client.rpc !== 'function') return;
    setTogglingRecurringId(bill.id);
    setRecurringError(null);
    setRecurringStatus(null);
    const nextActive = !bill.active;
    try {
      const { error: rpcError } = await client.rpc('set_recurring_expense_active', {
        p_id: bill.id,
        p_active: nextActive,
      });
      if (rpcError) {
        setRecurringError(toSafeErrorMessage(rpcError, 'Could not update recurring bill status.'));
        return;
      }
      setRecurringBills((prev) =>
        prev.map((r) => (r.id === bill.id ? { ...r, active: nextActive } : r))
      );
    } catch (err) {
      setRecurringError(toSafeErrorMessage(err, 'Could not update recurring bill status.'));
    } finally {
      setTogglingRecurringId(null);
    }
  };

  const handleDeleteRecurring = async (bill: RecurringExpense) => {
    const client = getDbClient();
    if (!user || deletingRecurringId || !client || typeof client.rpc !== 'function') return;
    setDeletingRecurringId(bill.id);
    setRecurringError(null);
    setRecurringStatus(null);
    try {
      const { error: rpcError } = await client.rpc('delete_recurring_expense', {
        p_id: bill.id,
      });
      if (rpcError) {
        setRecurringError(toSafeErrorMessage(rpcError, 'Could not delete recurring bill.'));
        return;
      }
      setRecurringBills((prev) => prev.filter((r) => r.id !== bill.id));
    } catch (err) {
      setRecurringError(toSafeErrorMessage(err, 'Could not delete recurring bill.'));
    } finally {
      setDeletingRecurringId(null);
    }
  };

  const openEditRecurring = (bill: RecurringExpense) => {
    setEditingRecurring(bill);
    setEditRecurringTitle(bill.title);
    setEditRecurringAmountStr((bill.amount_paise / 100).toFixed(2));
    setEditRecurringFrequency(bill.frequency);
    setEditRecurringNextDate(bill.next_run_date.substring(0, 10));
    setEditRecurringCategory(bill.category ?? '');
    setEditRecurringNotes(bill.notes ?? '');
    setEditRecurringError(null);
  };

  const handleSaveEditedRecurring = async (event: React.FormEvent) => {
    event.preventDefault();
    const client = getDbClient();
    if (
      !user ||
      !editingRecurring ||
      editRecurringSaving ||
      !client ||
      typeof client.rpc !== 'function'
    ) {
      return;
    }
    const cleanTitle = editRecurringTitle.trim();
    const { paise: amountPaise, error: amtError } =
      evaluateAmountExpression(editRecurringAmountStr);
    if (!cleanTitle) {
      setEditRecurringError('Enter a title for this recurring bill.');
      return;
    }
    if (amountPaise === null || amountPaise <= 0) {
      setEditRecurringError(amtError ?? 'Enter a valid positive amount.');
      return;
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(editRecurringNextDate)) {
      setEditRecurringError('Select a valid next cycle date.');
      return;
    }

    setEditRecurringSaving(true);
    setEditRecurringError(null);
    setRecurringStatus(null);
    try {
      const { error: rpcError } = await client.rpc('update_recurring_expense', {
        p_recurring_id: editingRecurring.id,
        p_title: cleanTitle,
        p_amount_paise: amountPaise,
        p_frequency: editRecurringFrequency,
        p_next_run_date: editRecurringNextDate,
        p_category: editRecurringCategory || null,
        p_notes: editRecurringNotes.trim() || null,
      });
      if (rpcError) {
        setEditRecurringError(toSafeErrorMessage(rpcError, 'Could not update recurring bill.'));
        return;
      }
      setRecurringBills((prev) =>
        prev.map((bill) =>
          bill.id === editingRecurring.id
            ? {
                ...bill,
                title: cleanTitle,
                amount_paise: amountPaise,
                frequency: editRecurringFrequency,
                next_run_date: editRecurringNextDate,
                category: editRecurringCategory || null,
                notes: editRecurringNotes.trim() || null,
              }
            : bill
        )
      );
      setEditingRecurring(null);
      setRecurringStatus(`Updated "${cleanTitle}".`);
    } catch (err) {
      setEditRecurringError(toSafeErrorMessage(err, 'Could not update recurring bill.'));
    } finally {
      setEditRecurringSaving(false);
    }
  };

  const availableCategories = useMemo(() => {
    const seen = new Set<string>(CATEGORIES);
    const extras: string[] = [];
    for (const item of items) {
      const cat = item.category?.trim();
      if (cat && !seen.has(cat)) {
        seen.add(cat);
        extras.push(cat);
      }
    }
    extras.sort((a, b) => a.localeCompare(b));
    return [...CATEGORIES, ...extras];
  }, [items]);

  const filtered = useMemo(() => {
    const q = localSearch.trim().toLowerCase();
    return items.filter((i) => {
      if (filter !== 'all' && i.type !== (filter === 'expenses' ? 'expense' : 'settlement')) {
        return false;
      }
      if (categoryFilter === 'uncategorized') {
        if (i.type !== 'expense' || Boolean(i.category?.trim())) {
          return false;
        }
      } else if (categoryFilter !== 'all') {
        if (i.type !== 'expense' || (i.category?.trim() ?? '') !== categoryFilter) {
          return false;
        }
      }
      if (!matchesDateRange(i.date, dateRange, filterReferenceDate)) {
        return false;
      }
      if (q && !i.title.toLowerCase().includes(q)) {
        return false;
      }
      return true;
    });
  }, [items, filter, categoryFilter, dateRange, filterReferenceDate, localSearch]);

  // On-device financial summary computed from loaded items (zero server cost)
  const localSummary = useMemo(() => {
    let inflowPaise = 0;
    let outflowPaise = 0;
    for (const item of filtered) {
      if (item.isPositive) inflowPaise += item.amountPaise;
      else outflowPaise += item.amountPaise;
    }
    return { count: filtered.length, inflowPaise, outflowPaise };
  }, [filtered]);

  // Items eligible for selection: only creator-owned expenses
  const selectableItems = useMemo(
    () => filtered.filter((i) => i.type === 'expense' && i.isOwned),
    [filtered]
  );

  const toggleSelect = (id: string) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const toggleSelectAll = () => {
    const selectableIds = selectableItems.map((i) => i.id);
    const allSelected = selectableIds.every((id) => selected.has(id));
    if (allSelected) {
      setSelected(new Set());
    } else {
      setSelected(new Set(selectableIds));
    }
  };

  const exitSelectMode = () => {
    setSelectMode(false);
    setSelected(new Set());
    setBulkDeleteError(null);
    setBulkDeleteResult(null);
  };

  const handleBulkDelete = async () => {
    if (!user || selected.size === 0) return;
    setBulkDeleting(true);
    setBulkDeleteError(null);
    try {
      const ids = Array.from(selected);
      const { data, error: rpcError } = await db.rpc('bulk_delete_my_expenses', {
        p_expense_ids: ids,
      });
      if (rpcError) {
        setBulkDeleteError(
          toSafeErrorMessage(rpcError, 'Failed to delete expenses. Please try again.')
        );
        return;
      }
      const result = data as { deleted: number; skipped: number } | null;
      const deletedCount = result?.deleted ?? 0;
      const skippedCount = result?.skipped ?? 0;
      setBulkDeleteResult({ deleted: deletedCount, skipped: skippedCount });
      if (deletedCount > 0 && skippedCount === 0) {
        const deletedIds = new Set(ids);
        setItems((prev) => prev.filter((item) => !deletedIds.has(item.id)));
      }
      setShowDeleteConfirm(false);
      setSelectMode(false);
      setSelected(new Set());
      // Invalidate cache and reload activity after deletion
      invalidateLedgerCaches(user.id);
      setLimit(PAGE_SIZE);
      void load(PAGE_SIZE, true);
    } catch (err) {
      setBulkDeleteError(toSafeErrorMessage(err, 'Failed to delete expenses. Please try again.'));
    } finally {
      setBulkDeleting(false);
    }
  };

  const sanitizeCsvCell = (value: string) => {
    const neutralized = /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
    return `"${neutralized.replace(/"/g, '""')}"`;
  };

  const exportCSV = () => {
    const headers = ['Date', 'Type', 'Title', 'Category', 'Amount (INR)'];
    const rows = filtered.map((i) => [
      sanitizeCsvCell(i.date.substring(0, 10)),
      sanitizeCsvCell(i.type),
      sanitizeCsvCell(i.title),
      sanitizeCsvCell(i.category ?? ''),
      (i.amountPaise / 100).toFixed(2),
    ]);
    const csv = [headers.join(','), ...rows.map((r) => r.join(','))].join('\n');
    void exportCsvDocument(
      `fall-split-activity-${new Date().toISOString().substring(0, 10)}.csv`,
      csv
    );
  };

  return (
    <div>
      <PageHeader
        title="Activity"
        subtitle={refreshing ? 'Refreshing…' : undefined}
        actions={
          <div className="flex items-center gap-1">
            {selectMode ? (
              <button
                type="button"
                onClick={exitSelectMode}
                className="btn-ghost rounded-full p-2"
                aria-label="Exit selection mode"
              >
                <X size={20} />
              </button>
            ) : (
              <>
                <button
                  type="button"
                  onClick={() => {
                    void load(limit, true);
                    void loadRecurring();
                  }}
                  disabled={refreshing}
                  className="btn-ghost rounded-full p-2"
                  aria-label="Refresh activity"
                >
                  <RefreshCw size={20} className={refreshing ? 'animate-spin' : ''} />
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setSelectMode(true);
                    setFilter('expenses');
                  }}
                  className="btn-ghost rounded-full p-2"
                  aria-label="Select expenses to delete"
                  title="Select to delete"
                >
                  <CheckSquare size={20} />
                </button>
                <button
                  onClick={exportCSV}
                  className="btn-ghost rounded-full p-2"
                  aria-label="Export CSV"
                >
                  <Download size={20} />
                </button>
              </>
            )}
          </div>
        }
      />
      <div className="page-content pt-4">
        {/* Bulk result banner */}
        {bulkDeleteResult && (
          <div
            className="mb-4 flex items-center justify-between rounded-lg border border-[rgb(var(--color-positive)/0.3)] bg-[rgb(var(--color-positive)/0.1)] p-3"
            role="status"
          >
            <p className="text-sm font-medium text-[rgb(var(--color-positive))]">
              {bulkDeleteResult.deleted} expense{bulkDeleteResult.deleted !== 1 ? 's' : ''} deleted
              {bulkDeleteResult.skipped > 0 && `, ${bulkDeleteResult.skipped} skipped`}.
            </p>
            <button
              type="button"
              onClick={() => setBulkDeleteResult(null)}
              className="text-muted"
              aria-label="Dismiss"
            >
              <X size={14} />
            </button>
          </div>
        )}

        {/* Select mode toolbar */}
        {selectMode && (
          <div className="mb-4 rounded-xl border border-[rgb(var(--color-border))] bg-[rgb(var(--color-bg-secondary))] p-3">
            <div className="flex items-center justify-between">
              <button
                type="button"
                onClick={toggleSelectAll}
                className="flex items-center gap-2 text-sm font-medium text-[rgb(var(--color-text-secondary))]"
              >
                {selectableItems.length > 0 && selectableItems.every((i) => selected.has(i.id)) ? (
                  <CheckSquare size={16} className="text-[rgb(var(--color-accent))]" />
                ) : (
                  <Square size={16} />
                )}
                {selected.size > 0 ? `${selected.size} selected` : 'Select all mine'}
              </button>
              {selected.size > 0 && (
                <button
                  type="button"
                  onClick={() => setShowDeleteConfirm(true)}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-[rgb(var(--color-negative))] px-3 py-1.5 text-xs font-semibold text-white"
                  aria-label={`Delete ${selected.size} selected expenses`}
                >
                  <Trash2 size={14} />
                  Delete {selected.size}
                </button>
              )}
            </div>
            <p className="text-muted mt-1.5 text-xs">
              Only expenses you created can be selected. Tap to select.
            </p>
          </div>
        )}

        {/* Filter tabs & on-device search */}
        {!selectMode && (
          <div className="mb-4 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="segmented grid-cols-3">
                {(['all', 'expenses', 'settlements'] as const).map((f) => (
                  <button
                    key={f}
                    type="button"
                    aria-pressed={filter === f}
                    onClick={() => setFilter(f)}
                    className={`segmented-item px-3 ${
                      filter === f ? 'segmented-item-active' : 'text-secondary'
                    }`}
                  >
                    {f.charAt(0).toUpperCase() + f.slice(1)}
                  </button>
                ))}
              </div>
              <button
                type="button"
                onClick={() => setShowMoreTools((prev) => !prev)}
                aria-expanded={showMoreTools}
                className={`chip inline-flex items-center gap-1.5 px-3 py-2 text-xs font-semibold ${
                  showMoreTools ||
                  showInsights ||
                  showRecurring ||
                  dateRange !== 'all' ||
                  categoryFilter !== 'all'
                    ? 'border-[rgb(var(--color-accent))] bg-[rgb(var(--color-accent))] text-white'
                    : ''
                }`}
              >
                <SlidersHorizontal size={14} aria-hidden="true" />
                {showMoreTools ? 'Hide filters' : 'More & filters'}
              </button>
            </div>

            {items.length > 0 && (
              <div className="relative">
                <Search
                  size={15}
                  className="text-muted absolute top-1/2 left-3 -translate-y-1/2"
                  aria-hidden="true"
                />
                <input
                  type="search"
                  value={localSearch}
                  onChange={(e) => setLocalSearch(e.target.value)}
                  placeholder="Filter activity by title…"
                  className="input pl-9 text-sm"
                  aria-label="Filter activity"
                />
              </div>
            )}

            {showMoreTools && (
              <div className="card space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <button
                    type="button"
                    onClick={() => setShowInsights((prev) => !prev)}
                    aria-expanded={showInsights}
                    className={`chip inline-flex items-center gap-1.5 px-3 py-2 text-xs font-semibold ${
                      showInsights
                        ? 'border-[rgb(var(--color-accent))] bg-[rgb(var(--color-accent))] text-white'
                        : ''
                    }`}
                  >
                    <BarChart3 size={14} aria-hidden="true" />
                    {showInsights ? 'Hide insights' : 'Spending insights'}
                  </button>
                  {items.length > 0 && (
                    <select
                      value={categoryFilter}
                      onChange={(e) => setCategoryFilter(e.target.value)}
                      aria-label="Filter by category"
                      className="input h-8 w-auto min-w-[140px] py-1 text-xs"
                    >
                      <option value="all">All categories</option>
                      <option value="uncategorized">Uncategorized</option>
                      {availableCategories.map((cat) => (
                        <option key={cat} value={cat}>
                          {cat}
                        </option>
                      ))}
                    </select>
                  )}
                </div>

                {showInsights && (
                  <Suspense
                    fallback={
                      <div className="card flex items-center justify-center py-8">
                        <Spinner size={22} />
                      </div>
                    }
                  >
                    <SpendingInsights items={items} />
                  </Suspense>
                )}

                {items.length > 0 && (
                  <>
                    <div
                      className="flex flex-wrap gap-1.5"
                      role="group"
                      aria-label="Date range filter"
                    >
                      {(
                        [
                          { value: 'all', label: 'All time' },
                          { value: 'this_month', label: 'This month' },
                          { value: 'last_30_days', label: 'Last 30 days' },
                        ] as const
                      ).map(({ value, label }) => (
                        <button
                          key={value}
                          type="button"
                          onClick={() => setDateRange(value)}
                          aria-pressed={dateRange === value}
                          className={`rounded-full px-2.5 py-1 text-xs font-medium transition-colors ${
                            dateRange === value
                              ? 'bg-[rgb(var(--color-accent)/0.15)] text-[rgb(var(--color-accent))]'
                              : 'bg-tertiary text-secondary'
                          }`}
                        >
                          {label}
                        </button>
                      ))}
                    </div>

                    <div className="card grid grid-cols-3 gap-2 py-2.5 text-center">
                      <div>
                        <p className="text-muted text-[11px]">Shown</p>
                        <p className="text-primary text-sm font-semibold tabular-nums">
                          {localSummary.count}
                        </p>
                      </div>
                      <div>
                        <p className="text-muted text-[11px]">Covered / In</p>
                        <p className="amount-positive text-sm">{formatINR(localSummary.inflowPaise)}</p>
                      </div>
                      <div>
                        <p className="text-muted text-[11px]">Owed / Paid</p>
                        <p className="amount-negative text-sm">
                          {formatINR(localSummary.outflowPaise)}
                        </p>
                      </div>
                    </div>
                  </>
                )}

                {/* Collapsible Recurring Bills section */}
                <div className="overflow-hidden rounded-xl border border-[rgb(var(--color-border))]">
                  <button
                    type="button"
                    onClick={() => setShowRecurring((prev) => !prev)}
                    aria-expanded={showRecurring}
                    className="flex w-full items-center justify-between gap-3 px-3.5 py-2.5 text-left"
                  >
                    <div className="flex items-center gap-2">
                      <Repeat
                        size={15}
                        className="text-[rgb(var(--color-accent-text))]"
                        aria-hidden="true"
                      />
                      <span className="text-primary text-xs font-semibold">Recurring Bills</span>
                      {recurringBills.length > 0 && (
                        <span className="bg-tertiary text-secondary rounded-full px-2 py-0.5 text-[11px] font-medium tabular-nums">
                          {recurringBills.length}
                        </span>
                      )}
                    </div>
                    {showRecurring ? (
                      <ChevronUp size={15} className="text-muted" aria-hidden="true" />
                    ) : (
                      <ChevronDown size={15} className="text-muted" aria-hidden="true" />
                    )}
                  </button>

                  {showRecurring && (
                    <div className="space-y-3 border-t border-[rgb(var(--color-border))] px-3.5 py-3">
                      <div className="flex items-center justify-between gap-2">
                        <p className="text-muted text-xs">
                          Scheduled expenses created automatically when due.
                        </p>
                        <button
                          type="button"
                          onClick={() => void handleProcessDueNow()}
                          disabled={processingDue || !hasDbRpc()}
                          className="btn-secondary min-h-8 flex-shrink-0 px-2.5 py-1 text-xs"
                        >
                          <RefreshCw
                            size={13}
                            className={processingDue ? 'animate-spin' : ''}
                            aria-hidden="true"
                          />
                          {processingDue ? 'Processing…' : 'Process due now'}
                        </button>
                      </div>

                      {recurringStatus && (
                        <p className="text-xs font-medium text-[rgb(var(--color-positive))]">
                          {recurringStatus}
                        </p>
                      )}
                      {recurringError && (
                        <p className="text-xs text-[rgb(var(--color-negative))]">{recurringError}</p>
                      )}

                      {recurringLoading ? (
                        <div className="flex justify-center py-3">
                          <Spinner size={18} />
                        </div>
                      ) : recurringBills.length === 0 ? (
                        <p className="text-muted py-1 text-xs">No recurring bills scheduled yet.</p>
                      ) : (
                        <ul className="divide-y divide-[rgb(var(--color-border))]">
                          {recurringBills.map((bill) => {
                            const isToggling = togglingRecurringId === bill.id;
                            const isDeleting = deletingRecurringId === bill.id;
                            return (
                              <li
                                key={bill.id}
                                className="flex items-center justify-between gap-3 py-2.5 first:pt-0 last:pb-0"
                              >
                                <div className="min-w-0 flex-1">
                                  <div className="flex items-center gap-1.5">
                                    <p className="text-primary truncate text-sm font-medium">
                                      {bill.title}
                                    </p>
                                    {!bill.active && (
                                      <span className="bg-tertiary text-muted rounded px-1.5 py-0.5 text-[10px] font-medium">
                                        Paused
                                      </span>
                                    )}
                                  </div>
                                  <p className="text-muted text-xs">
                                    {formatFrequencyLabel(bill.frequency)}
                                    {bill.category ? ` · ${bill.category}` : ''}
                                    {' · Next '}
                                    {format(
                                      parseLocalDate(bill.next_run_date) ??
                                        new Date(bill.next_run_date),
                                      'MMM d, yyyy'
                                    )}
                                  </p>
                                </div>
                                <div className="flex flex-shrink-0 items-center gap-1.5">
                                  <span className="text-primary mr-1 text-sm font-semibold tabular-nums">
                                    {formatINR(bill.amount_paise)}
                                  </span>
                                  <button
                                    type="button"
                                    onClick={() => openEditRecurring(bill)}
                                    disabled={isToggling || isDeleting}
                                    className="btn-ghost rounded-lg p-1.5"
                                    aria-label={`Edit ${bill.title}`}
                                    title="Edit"
                                  >
                                    <Edit3 size={15} aria-hidden="true" />
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => void handleToggleRecurringActive(bill)}
                                    disabled={isToggling || isDeleting}
                                    className="btn-ghost rounded-lg p-1.5"
                                    aria-label={
                                      bill.active ? `Pause ${bill.title}` : `Resume ${bill.title}`
                                    }
                                    title={bill.active ? 'Pause' : 'Resume'}
                                  >
                                    {bill.active ? (
                                      <Pause size={15} aria-hidden="true" />
                                    ) : (
                                      <Play size={15} aria-hidden="true" />
                                    )}
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => void handleDeleteRecurring(bill)}
                                    disabled={isToggling || isDeleting}
                                    className="btn-ghost rounded-lg p-1.5 text-[rgb(var(--color-negative))]"
                                    aria-label={`Delete ${bill.title}`}
                                    title="Delete"
                                  >
                                    <Trash2 size={15} aria-hidden="true" />
                                  </button>
                                </div>
                              </li>
                            );
                          })}
                        </ul>
                      )}
                    </div>
                  )}
                </div>
              </div>
            )}
          </div>
        )}

        {loading ? (
          <div className="flex justify-center py-8">
            <Spinner size={24} />
          </div>
        ) : error ? (
          <ErrorMessage message={error} retry={() => void load(limit, true)} />
        ) : filtered.length === 0 ? (
          items.length === 0 ? (
            <EmptyState
              icon={Activity}
              title="No activity yet"
              description="Add an expense to get started"
            />
          ) : (
            <div className="card py-6 text-center">
              <p className="text-primary text-sm font-medium">No matching activity</p>
              <p className="text-muted mt-1 text-xs">
                Try adjusting your search, category, or date range filter.
              </p>
              <button
                type="button"
                onClick={() => {
                  setFilter('all');
                  setCategoryFilter('all');
                  setDateRange('all');
                  setLocalSearch('');
                }}
                className="btn-secondary mt-3 px-3 py-1.5 text-xs"
              >
                Reset filters
              </button>
            </div>
          )
        ) : (
          <div>
            <div className="card overflow-hidden p-0">
              {filtered.map((item) => {
                const isSelectable = selectMode && item.type === 'expense' && item.isOwned;
                const isSelected = selected.has(item.id);
                return selectMode ? (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => isSelectable && toggleSelect(item.id)}
                    disabled={!isSelectable}
                    className={`fs-list-item w-full text-left ${
                      isSelected ? 'bg-[rgb(var(--color-accent)/0.08)]' : ''
                    } ${!isSelectable ? 'opacity-50' : ''}`}
                    aria-pressed={isSelectable ? isSelected : undefined}
                    aria-label={
                      isSelectable
                        ? `${isSelected ? 'Deselect' : 'Select'} ${item.title}`
                        : `${item.title} (not selectable)`
                    }
                  >
                    <div className="flex-shrink-0">
                      {isSelectable ? (
                        isSelected ? (
                          <CheckSquare
                            size={18}
                            className="text-[rgb(var(--color-accent))]"
                            aria-hidden="true"
                          />
                        ) : (
                          <Square size={18} className="text-muted" aria-hidden="true" />
                        )
                      ) : (
                        item.type === 'expense' ? (
                          <CategoryBadge category={item.category} size={36} />
                        ) : (
                          <div
                            className="flex h-9 w-9 flex-shrink-0 items-center justify-center rounded-xl bg-emerald-500/12 text-emerald-500"
                            aria-hidden="true"
                          >
                            <Handshake size={16} />
                          </div>
                        )
                      )}
                    </div>
                    <div className="min-w-0 flex-1">
                      <p className="text-primary truncate text-sm font-medium">{item.title}</p>
                      <p className="text-muted text-xs">
                        {format(parseLocalDate(item.date) ?? new Date(item.date), 'MMM d, yyyy')}
                        {item.type === 'settlement' && ' · Settlement'}
                      </p>
                    </div>
                    <p
                      className={
                        item.isPositive ? 'amount-positive text-sm' : 'amount-negative text-sm'
                      }
                    >
                      {item.isPositive ? '+' : '-'}
                      {formatINR(item.amountPaise)}
                    </p>
                  </button>
                ) : (
                  <Link key={item.id} to={item.link ?? '#'} className="fs-list-item">
                    {item.type === 'expense' ? (
                      <CategoryBadge category={item.category} size={38} />
                    ) : (
                      <div
                        className="flex h-[38px] w-[38px] flex-shrink-0 items-center justify-center rounded-xl bg-emerald-500/12 text-emerald-500"
                        aria-hidden="true"
                      >
                        <Handshake size={17} />
                      </div>
                    )}
                    <div className="min-w-0 flex-1">
                      <p className="text-primary truncate text-sm font-medium">{item.title}</p>
                      <p className="text-muted text-xs">
                        {format(parseLocalDate(item.date) ?? new Date(item.date), 'MMM d, yyyy')}
                        {item.type === 'expense' && item.category ? ` · ${item.category}` : ''}
                      </p>
                    </div>
                    <p
                      className={
                        item.isPositive ? 'amount-positive text-sm' : 'amount-negative text-sm'
                      }
                    >
                      {item.isPositive ? '+' : '-'}
                      {formatINR(item.amountPaise)}
                    </p>
                  </Link>
                );
              })}
            </div>

            {hasMore && (
              <div className="mt-4 flex flex-col items-center justify-center gap-2 pb-4 text-center">
                <p className="text-muted text-xs">Showing recent activity. Older records exist.</p>
                <button
                  type="button"
                  onClick={() => {
                    const nextLimit = limit + PAGE_SIZE;
                    setLimit(nextLimit);
                    void load(nextLimit);
                  }}
                  disabled={loadingMore}
                  className="btn-secondary rounded-lg px-4 py-2 text-xs font-medium"
                >
                  {loadingMore ? 'Loading older activity...' : 'Load older activity'}
                </button>
              </div>
            )}
          </div>
        )}
      </div>

      {/* Edit recurring bill dialog */}
      {editingRecurring && (
        <SheetDialog
          title="Edit recurring bill"
          onClose={() => !editRecurringSaving && setEditingRecurring(null)}
        >
          <form onSubmit={(e) => void handleSaveEditedRecurring(e)} className="space-y-4 p-5">
            <h2 className="text-primary text-base font-semibold">Edit recurring bill</h2>
            <div>
              <label htmlFor="recurring-edit-title" className="text-muted mb-1 block text-xs">
                Title
              </label>
              <input
                id="recurring-edit-title"
                type="text"
                value={editRecurringTitle}
                onChange={(e) => setEditRecurringTitle(e.target.value)}
                className="input text-sm"
                maxLength={120}
              />
            </div>
            <div>
              <label htmlFor="recurring-edit-amount" className="text-muted mb-1 block text-xs">
                Amount (₹)
              </label>
              <AmountExpressionInput
                id="recurring-edit-amount"
                compact
                className="text-sm"
                value={editRecurringAmountStr}
                onChange={setEditRecurringAmountStr}
                placeholder="0.00"
              />
            </div>
            <div>
              <p className="text-muted mb-1 text-xs">Frequency</p>
              <div className="grid grid-cols-4 gap-1.5">
                {RECURRING_FREQUENCIES.map((freq) => (
                  <button
                    key={freq.value}
                    type="button"
                    aria-pressed={editRecurringFrequency === freq.value}
                    onClick={() => setEditRecurringFrequency(freq.value)}
                    className={`rounded-lg px-2 py-1.5 text-xs font-medium transition-colors ${
                      editRecurringFrequency === freq.value
                        ? 'bg-[rgb(var(--color-accent))] text-white'
                        : 'bg-tertiary text-secondary'
                    }`}
                  >
                    {freq.label}
                  </button>
                ))}
              </div>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label htmlFor="recurring-edit-next-date" className="text-muted mb-1 block text-xs">
                  Next cycle
                </label>
                <input
                  id="recurring-edit-next-date"
                  type="date"
                  value={editRecurringNextDate}
                  onChange={(e) => setEditRecurringNextDate(e.target.value)}
                  className="input text-sm"
                />
              </div>
              <div>
                <label htmlFor="recurring-edit-category" className="text-muted mb-1 block text-xs">
                  Category
                </label>
                <select
                  id="recurring-edit-category"
                  value={editRecurringCategory}
                  onChange={(e) => setEditRecurringCategory(e.target.value)}
                  className="input text-sm"
                >
                  <option value="">No category</option>
                  {CATEGORIES.map((c) => (
                    <option key={c} value={c}>
                      {c}
                    </option>
                  ))}
                </select>
              </div>
            </div>
            <div>
              <label htmlFor="recurring-edit-notes" className="text-muted mb-1 block text-xs">
                Notes
              </label>
              <textarea
                id="recurring-edit-notes"
                value={editRecurringNotes}
                onChange={(e) => setEditRecurringNotes(e.target.value)}
                className="input text-sm"
                rows={2}
                maxLength={500}
              />
            </div>
            {editRecurringError && <ErrorMessage message={editRecurringError} />}
            <div className="flex gap-3">
              <button
                type="button"
                onClick={() => setEditingRecurring(null)}
                disabled={editRecurringSaving}
                className="btn-secondary flex-1"
              >
                Cancel
              </button>
              <button type="submit" disabled={editRecurringSaving} className="btn-primary flex-1">
                {editRecurringSaving ? <Spinner size={16} /> : 'Save changes'}
              </button>
            </div>
          </form>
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
                Only your created expenses will be deleted. Any expense with a pending settlement
                between participants will be skipped. Audit history is preserved.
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
                className="btn-danger flex-1"
              >
                {bulkDeleting ? (
                  <Spinner size={16} />
                ) : (
                  <>
                    <Trash2 size={16} /> Delete {selected.size}
                  </>
                )}
              </button>
            </div>
          </div>
        </SheetDialog>
      )}
    </div>
  );
}
