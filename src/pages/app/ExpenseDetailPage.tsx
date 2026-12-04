import { useEffect, useState, useCallback } from 'react';
import { useParams, useNavigate, Link } from 'react-router-dom';
import {
  Edit3,
  Trash2,
  ChevronRight,
  ChevronDown,
  Check,
  Clock,
  AlertTriangle,
  CheckCircle2,
  MessageSquare,
  History,
  Send,
  Copy,
  RefreshCw,
} from 'lucide-react';
import { useAuth } from '../../context/AuthContext';
import { supabase, db } from '../../lib/supabase';
import { readCache, writeCache, invalidateLedgerCaches, CacheKey } from '../../lib/pageCache';
import { toSafeErrorMessage } from '../../lib/errorMessages';
import { formatINR } from '../../lib/formatINR';
import { parseLocalDate } from '../../lib/date';
import { removeOperationsForExpense } from '../../lib/offlineQueue';
import { PageHeader } from '../../components/layout/PageHeader';
import { Avatar } from '../../components/ui/Avatar';
import { Spinner } from '../../components/ui/Spinner';
import { ErrorMessage } from '../../components/ui/ErrorMessage';
import { SheetDialog } from '../../components/ui/SheetDialog';
import type { ExpenseCommentWithAuthor, ExpenseHistoryWithActor } from '../../types';
import { format } from 'date-fns';

interface PayerRow {
  user_id: string;
  amount_paise: number;
  profile: { display_name: string; avatar_url: string | null } | null;
}

interface ShareRow {
  user_id: string;
  amount_paise: number;
  percentage: number | null;
  share_weight: number | null;
  profile: { display_name: string; avatar_url: string | null } | null;
}

interface ApprovalRow {
  id: string;
  user_id: string;
  status: 'pending' | 'approved' | 'disputed';
  dispute_reason: string | null;
  dispute_category: string | null;
  created_at: string;
  responded_at: string | null;
  profile: { display_name: string; avatar_url: string | null } | null;
}

interface ItemizedAllocationRow {
  user_id: string;
  amount_paise: number;
}

interface ExpenseItemRow {
  id: string;
  name: string;
  quantity: number;
  unit_price_paise: number;
  total_paise: number;
  item_type: string;
  sort_order: number;
  allocations?: ItemizedAllocationRow[];
}

interface ExpenseData {
  id: string;
  title: string;
  description: string | null;
  amount_paise: number;
  currency: string;
  split_method: string;
  expense_date: string;
  created_at: string;
  category: string | null;
  notes: string | null;
  receipt_url?: string | null;
  status: string;
  creator_id: string;
  creator: { display_name: string } | null;
  group: { id: string; name: string } | null;
  expense_payers: PayerRow[];
  expense_shares: ShareRow[];
  expense_items?: ExpenseItemRow[];
  expense_approvals?: ApprovalRow[];
  expense_comments?: ExpenseCommentWithAuthor[];
  expense_history?: ExpenseHistoryWithActor[];
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function readHistoryField(
  data: Record<string, unknown> | null,
  primaryKey: string,
  fallbackKey: string
): unknown {
  if (!data) return undefined;
  return data[primaryKey] !== undefined ? data[primaryKey] : data[fallbackKey];
}

const DISPUTE_CATEGORIES = [
  'Incorrect total',
  'Incorrect personal share',
  'Incorrect payer',
  'Incorrect participant list',
  'Other',
];

export function ExpenseDetailPage() {
  const { expenseId } = useParams<{ expenseId: string }>();
  const { user } = useAuth();
  const navigate = useNavigate();
  const [expense, setExpense] = useState<ExpenseData | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [showDeleteConfirm, setShowDeleteConfirm] = useState(false);

  // Approval and Dispute state
  const [approving, setApproving] = useState(false);
  const [disputing, setDisputing] = useState(false);
  const [showDisputeModal, setShowDisputeModal] = useState(false);
  const [disputeCategory, setDisputeCategory] = useState<string>('Incorrect personal share');
  const [disputeReason, setDisputeReason] = useState<string>('');
  const [approvalError, setApprovalError] = useState<string | null>(null);
  const [showConfirmedModal, setShowConfirmedModal] = useState(false);

  // Receipt photo state
  const [receiptSignedUrl, setReceiptSignedUrl] = useState<string | null>(null);
  const [showReceiptZoom, setShowReceiptZoom] = useState(false);

  // Comments thread state
  const [comments, setComments] = useState<ExpenseCommentWithAuthor[]>([]);
  const [commentBody, setCommentBody] = useState('');
  const [postingComment, setPostingComment] = useState(false);
  const [deletingCommentId, setDeletingCommentId] = useState<string | null>(null);
  const [commentError, setCommentError] = useState<string | null>(null);

  // Collapsible edit & approval history state
  const [history, setHistory] = useState<ExpenseHistoryWithActor[]>([]);
  const [showHistory, setShowHistory] = useState(false);

  const fetchExpense = useCallback(
    async (forceRefresh = false) => {
      if (!expenseId) return;
      const cacheUserId = user?.id ?? '';
      const cached = cacheUserId
        ? readCache<ExpenseData>(cacheUserId, CacheKey.expenseDetail(expenseId))
        : { data: null, isStale: true };
      if (cached.data !== null) {
        setExpense(cached.data);
        setComments(cached.data.expense_comments ?? []);
        setHistory(cached.data.expense_history ?? []);
        setLoading(false);
        if (!cached.isStale && !forceRefresh) {
          return;
        }
        setRefreshing(true);
      } else if (forceRefresh) {
        setLoading(true);
      }
      setLoadError(null);
      try {
        const { data, error: err } = await supabase
          .from('expenses')
          .select(
            '*, creator:creator_id (id, display_name, avatar_url, username), group:group_id (id, name, type), expense_payers (user_id, amount_paise, profile:user_id (id, display_name, avatar_url, username)), expense_shares (user_id, amount_paise, percentage, share_weight, profile:user_id (id, display_name, avatar_url, username))'
          )
          .eq('id', expenseId)
          .neq('status', 'deleted')
          .single();
        if (err || !data) {
          if (cached.data === null) {
            setLoadError('Expense not found or access denied.');
          }
          return;
        }

        let loadedItems: ExpenseItemRow[] = [];
        if ((data as unknown as ExpenseData).split_method === 'itemized') {
          try {
            const { data: itemsData, error: itemsErr } = await supabase
              .from('expense_items')
              .select(
                'id, name, quantity, unit_price_paise, total_paise, item_type, sort_order, allocations:expense_item_allocations (user_id, amount_paise)'
              )
              .eq('expense_id', expenseId);
            if (!itemsErr && Array.isArray(itemsData)) {
              loadedItems = [...(itemsData as unknown as ExpenseItemRow[])].sort(
                (a, b) => (a.sort_order ?? 0) - (b.sort_order ?? 0)
              );
            }
          } catch {
            // Optional itemized detail table or minimal test mock
          }
        }

        let approvals: ApprovalRow[] = [];
        try {
          const { data: approvalData, error: approvalErr } = await supabase
            .from('expense_approvals')
            .select(
              'id, user_id, status, dispute_reason, dispute_category, created_at, responded_at, profile:user_id (id, display_name, avatar_url, username)'
            )
            .eq('expense_id', expenseId);
          if (!approvalErr && Array.isArray(approvalData)) {
            approvals = approvalData as unknown as ApprovalRow[];
          }
        } catch {
          // Table not present yet in unmigrated database
        }

        let loadedComments: ExpenseCommentWithAuthor[] = [];
        try {
          const { data: commentData, error: commentErr } = await supabase
            .from('expense_comments')
            .select(
              'id, expense_id, author_id, body, created_at, author:author_id (id, username, display_name, avatar_url)'
            )
            .eq('expense_id', expenseId);
          if (!commentErr && Array.isArray(commentData)) {
            loadedComments = [...(commentData as unknown as ExpenseCommentWithAuthor[])].sort(
              (a, b) => new Date(a.created_at).getTime() - new Date(b.created_at).getTime()
            );
          }
        } catch {
          // Table not present yet or minimal test mock
        }

        let loadedHistory: ExpenseHistoryWithActor[] = [];
        try {
          const { data: historyData, error: historyErr } = await supabase
            .from('expense_history')
            .select(
              'id, expense_id, changed_by, change_type, previous_data, new_data, changed_at, actor:changed_by (id, username, display_name, avatar_url)'
            )
            .eq('expense_id', expenseId);
          if (!historyErr && Array.isArray(historyData)) {
            loadedHistory = [...(historyData as unknown as ExpenseHistoryWithActor[])].sort(
              (a, b) => new Date(b.changed_at).getTime() - new Date(a.changed_at).getTime()
            );
          }
        } catch {
          // Table not accessible or minimal test mock
        }

        let nextReceiptSignedUrl: string | null = null;
        const receiptPath = (data as unknown as ExpenseData).receipt_url;
        const storageClient = (
          supabase as unknown as {
            storage?: {
              from: (bucket: string) => {
                createSignedUrl: (
                  path: string,
                  expiresIn: number
                ) => Promise<{ data: { signedUrl: string } | null; error: unknown }>;
              };
            };
          }
        ).storage;
        if (receiptPath && typeof storageClient?.from === 'function') {
          try {
            const { data: signedData, error: signedErr } = await storageClient
              .from('receipts')
              .createSignedUrl(receiptPath, 300);
            if (!signedErr && signedData?.signedUrl) {
              nextReceiptSignedUrl = signedData.signedUrl;
            }
          } catch {
            // Storage unavailable or signed URL failed
          }
        }

        const fullExpense: ExpenseData = {
          ...(data as unknown as ExpenseData),
          expense_items: loadedItems,
          expense_approvals: approvals,
          expense_comments: loadedComments,
          expense_history: loadedHistory,
        };
        setExpense(fullExpense);
        setComments(loadedComments);
        setHistory(loadedHistory);
        setReceiptSignedUrl(nextReceiptSignedUrl);
        if (cacheUserId) {
          writeCache(cacheUserId, CacheKey.expenseDetail(expenseId), fullExpense);
        }
      } catch {
        if (cached.data === null) {
          setLoadError('Expense could not be loaded. Please try again.');
        }
      } finally {
        setLoading(false);
        setRefreshing(false);
      }
    },
    [expenseId, user?.id]
  );

  const load = useCallback(
    async (forceRefresh = false) => {
      await fetchExpense(forceRefresh);
    },
    [fetchExpense]
  );

  useEffect(() => {
    let active = true;
    const timer = setTimeout(() => {
      if (active) {
        void fetchExpense(false);
      }
    }, 0);
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [fetchExpense]);

  const handleApprove = async () => {
    if (!expense || !user) return;
    setApproving(true);
    setApprovalError(null);
    try {
      const { data: res, error: err } = (await db.rpc('respond_to_expense_approval', {
        p_expense_id: expense.id,
        p_action: 'approve',
      })) as {
        data: { success?: boolean; all_approved?: boolean; expense_status?: string } | null;
        error: { message: string } | null;
      };

      if (err) {
        setApprovalError(toSafeErrorMessage(err, 'Could not approve expense.'));
        return;
      }

      if (res?.all_approved || res?.expense_status === 'confirmed') {
        setShowConfirmedModal(true);
      }
      invalidateLedgerCaches(user.id);
      await load(true);
    } catch (e) {
      setApprovalError(toSafeErrorMessage(e, 'Failed to approve expense.'));
    } finally {
      setApproving(false);
    }
  };

  const handleDispute = async () => {
    if (!expense || !user) return;
    const cleanReason = disputeReason.trim();
    if (cleanReason.length < 3) {
      setApprovalError('A valid dispute reason of at least 3 characters is required.');
      return;
    }
    setDisputing(true);
    setApprovalError(null);
    try {
      const { error: err } = (await db.rpc('respond_to_expense_approval', {
        p_expense_id: expense.id,
        p_action: 'dispute',
        p_dispute_category: disputeCategory,
        p_dispute_reason: cleanReason,
      })) as { error: { message: string } | null };

      if (err) {
        setApprovalError(toSafeErrorMessage(err, 'Could not record dispute.'));
        return;
      }

      setShowDisputeModal(false);
      setDisputeReason('');
      invalidateLedgerCaches(user.id);
      await load(true);
    } catch (e) {
      setApprovalError(toSafeErrorMessage(e, 'Failed to record dispute.'));
    } finally {
      setDisputing(false);
    }
  };

  const handleAddComment = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!expense || !user) return;
    const trimmed = commentBody.trim();
    if (!trimmed) return;
    setPostingComment(true);
    setCommentError(null);
    try {
      const { error: err } = await db.rpc('add_expense_comment', {
        p_expense_id: expense.id,
        p_body: trimmed,
      });
      if (err) {
        setCommentError(toSafeErrorMessage(err, 'Could not post comment.'));
        return;
      }
      setCommentBody('');
      await load(true);
    } catch (e) {
      setCommentError(toSafeErrorMessage(e, 'Could not post comment.'));
    } finally {
      setPostingComment(false);
    }
  };

  const handleDeleteComment = async (commentId: string) => {
    if (!user) return;
    setDeletingCommentId(commentId);
    setCommentError(null);
    try {
      const { error: err } = await db.rpc('delete_expense_comment', {
        p_comment_id: commentId,
      });
      if (err) {
        setCommentError(toSafeErrorMessage(err, 'Could not delete comment.'));
        return;
      }
      setComments((prev) => prev.filter((c) => c.id !== commentId));
      await load(true);
    } catch (e) {
      setCommentError(toSafeErrorMessage(e, 'Could not delete comment.'));
    } finally {
      setDeletingCommentId(null);
    }
  };

  const handleDelete = async () => {
    if (!expense || !user) return;
    setDeleting(true);
    setDeleteError(null);
    try {
      const { error: deleteErr } = await db.rpc('delete_expense', {
        p_expense_id: expense.id,
      });
      if (deleteErr) {
        setDeleteError(toSafeErrorMessage(deleteErr, 'Failed to delete expense.'));
        setShowDeleteConfirm(false);
        setDeleting(false);
        return;
      }
      await removeOperationsForExpense(expense.id, user.id);
      invalidateLedgerCaches(user.id);
      if (expense.group?.id) {
        navigate(`/groups/${expense.group.id}`, { replace: true });
      } else {
        navigate(-1);
      }
    } catch (err) {
      setDeleteError(toSafeErrorMessage(err, 'Failed to delete expense.'));
      setShowDeleteConfirm(false);
      setDeleting(false);
    }
  };

  // Only allow edit/void if this user created the expense AND it's not deleted
  const isCreator =
    expense?.creator_id === user?.id &&
    expense?.status !== 'deleted' &&
    expense?.status !== 'voided';

  if (loading)
    return (
      <div className="flex justify-center py-16">
        <Spinner size={32} />
      </div>
    );
  if (loadError)
    return (
      <div className="p-4">
        <ErrorMessage message={loadError} />
      </div>
    );
  if (!expense) return null;

  const payers = expense.expense_payers;
  const shares = expense.expense_shares;
  const approvals = expense.expense_approvals ?? [];
  const creator = expense.creator;
  const group = expense.group;

  const userShare = shares.find((s) => s.user_id === user?.id);
  const myApproval = approvals.find((a) => a.user_id === user?.id);
  const canApproveOrDispute = myApproval && myApproval.status === 'pending';

  const participantNameById = new Map<string, string>();
  if (creator?.display_name) participantNameById.set(expense.creator_id, creator.display_name);
  for (const p of payers) {
    if (p.profile?.display_name) participantNameById.set(p.user_id, p.profile.display_name);
  }
  for (const s of shares) {
    if (s.profile?.display_name) participantNameById.set(s.user_id, s.profile.display_name);
  }

  const splitMethodLabels: Record<string, string> = {
    equal: 'Equal split',
    unequal: 'Custom amounts',
    percentage: 'Percentage split',
    shares: 'Shares',
    itemized: 'Itemized',
    manual: 'Manual',
  };

  const handleSplitAgain = () => {
    if (!expense) return;
    navigate('/expenses/new', {
      state: {
        duplicateFrom: {
          title: expense.title,
          amountPaise: expense.amount_paise,
          category: expense.category,
          notes: expense.notes,
          groupId: expense.group?.id ?? null,
          splitMethod:
            expense.split_method === 'manual' ? 'adjustment' : (expense.split_method as 'equal'),
        },
      },
    });
  };

  return (
    <div>
      <PageHeader
        title="Expense"
        subtitle={refreshing ? 'Refreshing…' : undefined}
        back
        actions={
          <div className="flex items-center gap-0.5">
            {user && (
              <button
                type="button"
                onClick={handleSplitAgain}
                className="btn-ghost min-h-10 min-w-10 rounded-full p-2"
                aria-label="Split again"
                title="Split again"
              >
                <Copy size={18} />
              </button>
            )}
            <button
              type="button"
              onClick={() => void load(true)}
              disabled={refreshing}
              className="btn-ghost min-h-10 min-w-10 rounded-full p-2"
              aria-label="Refresh expense"
            >
              <RefreshCw size={18} className={refreshing ? 'animate-spin' : ''} />
            </button>
            {isCreator && (
              <>
                <Link
                  to={`/expenses/${expense.id}/edit`}
                  className="btn-ghost min-h-10 min-w-10 rounded-full p-2"
                  aria-label="Edit expense"
                >
                  <Edit3 size={18} />
                </Link>
                <button
                  type="button"
                  onClick={() => setShowDeleteConfirm(true)}
                  className="btn-ghost min-h-10 min-w-10 rounded-full p-2 text-[rgb(var(--color-negative))]"
                  aria-label="Delete expense"
                >
                  <Trash2 size={18} />
                </button>
              </>
            )}
          </div>
        }
      />

      <div className="page-content space-y-4 pt-4">
        {deleteError && <ErrorMessage message={deleteError} />}

        {/* Expense Header Ticket Card */}
        <div className="card-elevated relative overflow-hidden">
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-2">
                {expense.status === 'pending_approval' && (
                  <span className="badge-pending inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-xs font-semibold">
                    <Clock size={12} /> Pending Approval
                  </span>
                )}
                {expense.status === 'disputed' && (
                  <span className="badge-negative inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-xs font-semibold">
                    <AlertTriangle size={12} /> Disputed
                  </span>
                )}
                {(expense.status === 'confirmed' || expense.status === 'active') && (
                  <span className="badge-positive inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-xs font-semibold">
                    <Check size={12} /> Confirmed
                  </span>
                )}
                {(expense.status === 'voided' || expense.status === 'cancelled') && (
                  <span className="badge-neutral inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-xs font-medium">
                    Cancelled
                  </span>
                )}
                {expense.category && (
                  <span className="chip px-2.5 py-0.5 text-[11px]">{expense.category}</span>
                )}
              </div>
              <h1 className="text-primary mt-2 text-2xl font-extrabold tracking-tight">
                {expense.title}
              </h1>
              {expense.description && (
                <p className="text-muted mt-1 text-sm">{expense.description}</p>
              )}
              {group && (
                <Link
                  to={`/groups/${group.id}`}
                  className="mt-1.5 inline-flex items-center gap-1 text-xs font-semibold text-[rgb(var(--color-accent-text))] hover:underline"
                >
                  {group.name} <ChevronRight size={12} />
                </Link>
              )}
            </div>
            <div className="text-right">
              <p className="text-primary text-2xl font-black tracking-tight tabular-nums sm:text-3xl">
                {formatINR(expense.amount_paise)}
              </p>
              <p className="text-muted text-[11px] font-semibold tracking-wider uppercase">
                {expense.currency}
              </p>
            </div>
          </div>
          <div className="mt-4 grid grid-cols-2 gap-3 border-t border-dashed border-[rgb(var(--color-border))] pt-4">
            <div>
              <p className="text-muted text-[11px] font-semibold tracking-wide uppercase">Date</p>
              <p className="text-primary mt-0.5 text-sm font-medium">
                {format(
                  parseLocalDate(expense.expense_date) ?? new Date(expense.expense_date),
                  'MMM d, yyyy'
                )}
              </p>
            </div>
            <div>
              <p className="text-muted text-[11px] font-semibold tracking-wide uppercase">Split</p>
              <p className="text-primary mt-0.5 text-sm font-medium">
                {splitMethodLabels[expense.split_method] ?? expense.split_method}
              </p>
            </div>
            {expense.notes && (
              <div className="col-span-2">
                <p className="text-muted text-[11px] font-semibold tracking-wide uppercase">
                  Notes
                </p>
                <p className="text-secondary mt-0.5 text-sm leading-relaxed">{expense.notes}</p>
              </div>
            )}
          </div>
        </div>

        {/* Action card for participant approval */}
        {canApproveOrDispute && (
          <div className="card border-[rgb(var(--color-pending)/0.3)] bg-[rgb(var(--color-pending)/0.05)] p-4">
            <div className="flex items-start gap-3">
              <Clock className="mt-0.5 text-[rgb(var(--color-pending))]" size={20} />
              <div className="flex-1">
                <p className="text-primary text-sm font-semibold">Your approval is required</p>
                <p className="text-muted mt-0.5 text-xs">
                  Review your allocated share of {formatINR(userShare?.amount_paise ?? 0)} and
                  confirm or dispute this expense.
                </p>
                {approvalError && (
                  <p className="mt-2 text-xs text-[rgb(var(--color-negative))]">{approvalError}</p>
                )}
                <div className="mt-3 flex gap-2">
                  <button
                    type="button"
                    onClick={() => void handleApprove()}
                    disabled={approving}
                    className="btn-primary inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium"
                  >
                    {approving ? <Spinner size={14} /> : <Check size={14} />} Approve
                  </button>
                  <button
                    type="button"
                    onClick={() => setShowDisputeModal(true)}
                    disabled={approving}
                    className="btn-secondary inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium text-[rgb(var(--color-negative))]"
                  >
                    <AlertTriangle size={14} /> Dispute
                  </button>
                </div>
              </div>
            </div>
          </div>
        )}

        {/* Participant Approvals List */}
        {approvals.length > 0 && (
          <div>
            <p className="section-title mb-2">Participant approvals</p>
            <div className="card overflow-hidden p-0">
              {approvals.map((app) => (
                <div key={app.id} className="list-item">
                  <Avatar
                    src={app.profile?.avatar_url ?? null}
                    name={app.profile?.display_name ?? 'Participant'}
                    size={32}
                  />
                  <div className="flex-1">
                    <p className="text-primary text-sm font-medium">
                      {app.profile?.display_name ?? 'Participant'}
                    </p>
                    {app.status === 'disputed' && (
                      <p className="mt-0.5 text-xs text-[rgb(var(--color-negative))]">
                        Disputed: {app.dispute_category ?? 'General dispute'}
                        {app.dispute_reason ? ` — "${app.dispute_reason}"` : ''}
                      </p>
                    )}
                  </div>
                  <div>
                    {app.status === 'approved' && (
                      <span className="badge-positive inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-xs">
                        <Check size={12} /> Approved
                      </span>
                    )}
                    {app.status === 'disputed' && (
                      <span className="badge-negative inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-xs">
                        <AlertTriangle size={12} /> Disputed
                      </span>
                    )}
                    {app.status === 'pending' && (
                      <span className="badge-pending inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-xs">
                        <Clock size={12} /> Pending
                      </span>
                    )}
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}

        {(expense.expense_items?.length ?? 0) > 0 && (
          <div>
            <p className="section-title mb-2">Itemized breakdown</p>
            <div className="card overflow-hidden p-0">
              {expense.expense_items!.map((item) => {
                const isDiscount = item.item_type === 'discount' || item.total_paise < 0;
                const breakdown = (item.allocations ?? [])
                  .filter((a) => a.amount_paise > 0)
                  .map(
                    (a) =>
                      `${participantNameById.get(a.user_id) ?? a.user_id}: ${formatINR(a.amount_paise)}`
                  )
                  .join(' · ');
                return (
                  <div
                    key={item.id}
                    className="border-app flex items-start justify-between gap-3 border-b px-4 py-2.5 last:border-0"
                  >
                    <div className="min-w-0 flex-1">
                      <p className="text-primary text-sm font-medium">{item.name}</p>
                      {item.item_type === 'item' && item.quantity > 1 && (
                        <p className="text-muted text-xs tabular-nums">
                          {item.quantity} × {formatINR(item.unit_price_paise)}
                        </p>
                      )}
                      {breakdown && <p className="text-muted mt-0.5 text-xs">{breakdown}</p>}
                    </div>
                    <span
                      className={`shrink-0 text-sm font-semibold tabular-nums ${
                        isDiscount ? 'text-[rgb(var(--color-positive))]' : 'text-primary'
                      }`}
                    >
                      {isDiscount
                        ? `-${formatINR(Math.abs(item.total_paise))}`
                        : formatINR(item.total_paise)}
                    </span>
                  </div>
                );
              })}
            </div>
          </div>
        )}

        <div>
          <p className="section-title mb-2">Paid by</p>
          <div className="card overflow-hidden p-0">
            {payers.map((p) => (
              <div key={p.user_id} className="list-item">
                <Avatar
                  src={p.profile?.avatar_url ?? null}
                  name={p.profile?.display_name ?? 'Unknown'}
                  size={32}
                />
                <span className="text-primary flex-1 text-sm">
                  {p.profile?.display_name ?? 'Unknown'}
                </span>
                <span className="text-primary text-sm font-semibold tabular-nums">
                  {formatINR(p.amount_paise)}
                </span>
              </div>
            ))}
          </div>
        </div>

        <div>
          <p className="section-title mb-2">Shares</p>
          <div className="card overflow-hidden p-0">
            {shares.map((s) => {
              const isPayer = payers.some((p) => p.user_id === s.user_id);
              const payerAmt = payers.find((p) => p.user_id === s.user_id)?.amount_paise ?? 0;
              const netPaise = isPayer ? payerAmt - s.amount_paise : -s.amount_paise;
              return (
                <div key={s.user_id} className="list-item">
                  <Avatar
                    src={s.profile?.avatar_url ?? null}
                    name={s.profile?.display_name ?? 'Unknown'}
                    size={32}
                  />
                  <div className="flex-1">
                    <p className="text-primary text-sm">{s.profile?.display_name ?? 'Unknown'}</p>
                    {s.percentage != null && <p className="text-muted text-xs">{s.percentage}%</p>}
                    {s.share_weight != null && (
                      <p className="text-muted text-xs">{s.share_weight} shares</p>
                    )}
                  </div>
                  <div className="text-right">
                    <p className="text-primary text-sm font-semibold tabular-nums">
                      {formatINR(s.amount_paise)}
                    </p>
                    {isPayer && netPaise !== 0 && (
                      <p
                        className={`text-xs tabular-nums ${netPaise > 0 ? 'text-[rgb(var(--color-positive))]' : 'text-[rgb(var(--color-negative))]'}`}
                      >
                        net {netPaise > 0 ? '+' : ''}
                        {formatINR(netPaise)}
                      </p>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        </div>

        <p className="text-muted text-center text-xs">
          Added by {creator?.display_name ?? 'Unknown'} ·{' '}
          {format(new Date(expense.created_at), 'MMM d, yyyy')}
        </p>

        {/* Attached Receipt Photo */}
        {receiptSignedUrl && (
          <div>
            <p className="section-title mb-2">Receipt</p>
            <button
              type="button"
              onClick={() => setShowReceiptZoom(true)}
              className="card block w-full overflow-hidden p-2 text-left transition-opacity hover:opacity-90"
              aria-label="View receipt photo"
            >
              <img
                src={receiptSignedUrl}
                alt="Expense receipt"
                className="max-h-48 w-full rounded-lg object-cover"
              />
              <p className="text-muted mt-1.5 text-center text-xs">Tap to zoom receipt</p>
            </button>
          </div>
        )}

        {/* Comments Thread */}
        <div className="space-y-2">
          <p className="section-title flex items-center gap-1.5">
            <MessageSquare size={14} />
            Comments {comments.length > 0 ? `(${comments.length})` : ''}
          </p>
          <div className="card space-y-3">
            {comments.length === 0 ? (
              <p className="text-muted text-xs">No comments yet.</p>
            ) : (
              <div className="space-y-2.5">
                {comments.map((comment) => {
                  const authorName =
                    comment.author?.display_name ??
                    participantNameById.get(comment.author_id) ??
                    'Participant';
                  const isOwnComment = user?.id === comment.author_id;
                  return (
                    <div
                      key={comment.id}
                      className="border-app flex items-start gap-2.5 border-b pb-2.5 last:border-0 last:pb-0"
                    >
                      <Avatar
                        src={comment.author?.avatar_url ?? null}
                        name={authorName}
                        size={28}
                      />
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-primary text-xs font-semibold">{authorName}</span>
                          <span className="text-muted text-[11px]">
                            {format(new Date(comment.created_at), 'MMM d, h:mm a')}
                          </span>
                        </div>
                        <p className="text-secondary mt-0.5 text-sm break-words">{comment.body}</p>
                      </div>
                      {isOwnComment && (
                        <button
                          type="button"
                          onClick={() => void handleDeleteComment(comment.id)}
                          disabled={deletingCommentId === comment.id}
                          className="text-muted p-1 hover:text-[rgb(var(--color-negative))]"
                          aria-label="Delete comment"
                        >
                          <Trash2 size={14} />
                        </button>
                      )}
                    </div>
                  );
                })}
              </div>
            )}

            {commentError && <ErrorMessage message={commentError} />}

            {user && (
              <form onSubmit={(e) => void handleAddComment(e)} className="flex gap-2">
                <input
                  type="text"
                  value={commentBody}
                  onChange={(e) => setCommentBody(e.target.value)}
                  placeholder="Add a comment…"
                  aria-label="Add a comment"
                  maxLength={500}
                  className="input flex-1 text-sm"
                />
                <button
                  type="submit"
                  disabled={postingComment || !commentBody.trim()}
                  className="btn-primary inline-flex items-center gap-1 px-3 py-2 text-xs"
                  aria-label="Post comment"
                >
                  {postingComment ? <Spinner size={14} /> : <Send size={14} />}
                  Post
                </button>
              </form>
            )}
          </div>
        </div>

        {/* Collapsible Edit & Approval History Timeline */}
        <div className="card p-3">
          <button
            type="button"
            aria-expanded={showHistory}
            onClick={() => setShowHistory((v) => !v)}
            className="text-primary flex w-full items-center justify-between text-xs font-semibold"
          >
            <span className="flex items-center gap-1.5">
              <History size={14} />
              Edit & Approval History {history.length > 0 ? `(${history.length})` : ''}
            </span>
            <ChevronDown
              size={14}
              className={`transition-transform ${showHistory ? 'rotate-180' : ''}`}
            />
          </button>

          {showHistory && (
            <div className="mt-3 space-y-2.5">
              {history.length === 0 ? (
                <p className="text-muted text-xs">No edit history recorded yet.</p>
              ) : (
                history.map((entry) => {
                  const prev = asRecord(entry.previous_data);
                  const next = asRecord(entry.new_data);
                  const prevAmount = readHistoryField(
                    prev,
                    'previous_amount_paise',
                    'amount_paise'
                  );
                  const newAmount = readHistoryField(next, 'new_amount_paise', 'amount_paise');
                  const prevTitle = readHistoryField(prev, 'previous_title', 'title');
                  const newTitle = readHistoryField(next, 'new_title', 'title');
                  const actorName =
                    entry.actor?.display_name ??
                    participantNameById.get(entry.changed_by) ??
                    'Participant';

                  return (
                    <div key={entry.id} className="border-app space-y-1 border-l-2 pl-3 text-xs">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="text-primary font-semibold">{actorName}</span>
                        <span className="text-muted text-[11px]">
                          {format(new Date(entry.changed_at), 'MMM d, yyyy · h:mm a')}
                        </span>
                      </div>
                      <p className="text-secondary font-mono text-[11px]">{entry.change_type}</p>
                      {typeof prevAmount === 'number' && typeof newAmount === 'number' && (
                        <p className="text-secondary tabular-nums">
                          {formatINR(prevAmount)} → {formatINR(newAmount)}
                        </p>
                      )}
                      {typeof prevTitle === 'string' &&
                        typeof newTitle === 'string' &&
                        prevTitle !== newTitle && (
                          <p className="text-secondary">
                            {prevTitle} → {newTitle}
                          </p>
                        )}
                    </div>
                  );
                })
              )}
            </div>
          )}
        </div>

        {/* Receipt Zoom Modal */}
        {showReceiptZoom && receiptSignedUrl && (
          <SheetDialog title="Receipt photo" onClose={() => setShowReceiptZoom(false)}>
            <div className="space-y-3 p-4">
              <div className="flex items-center justify-between">
                <h2 className="text-primary text-base font-bold">Receipt photo</h2>
                <button
                  type="button"
                  onClick={() => setShowReceiptZoom(false)}
                  className="btn-secondary px-3 py-1 text-xs"
                >
                  Close
                </button>
              </div>
              <img
                src={receiptSignedUrl}
                alt="Expense receipt full size"
                className="max-h-[75dvh] w-full rounded-xl object-contain"
              />
            </div>
          </SheetDialog>
        )}

        {/* Delete Confirmation Dialog */}
        {showDeleteConfirm && (
          <SheetDialog
            title="Delete expense"
            role="alertdialog"
            onClose={() => {
              if (!deleting) setShowDeleteConfirm(false);
            }}
          >
            <div className="space-y-4 p-5">
              <p className="text-primary text-base font-semibold">
                Delete &ldquo;{expense.title}&rdquo; ({formatINR(expense.amount_paise)})?
              </p>
              <p className="text-muted text-xs">
                This will permanently delete this expense and update all participant balances. This
                action cannot be undone. Confirmed settlements will not be affected.
              </p>
              <div className="flex gap-3">
                <button
                  type="button"
                  onClick={() => setShowDeleteConfirm(false)}
                  className="btn-secondary flex-1"
                  disabled={deleting}
                >
                  Cancel
                </button>
                <button
                  type="button"
                  onClick={() => void handleDelete()}
                  className="btn-danger inline-flex flex-1 items-center justify-center gap-2"
                  disabled={deleting}
                >
                  {deleting ? <Spinner size={16} /> : <Trash2 size={16} />}
                  {deleting ? 'Deleting...' : 'Delete'}
                </button>
              </div>
            </div>
          </SheetDialog>
        )}

        {/* Dispute Modal (Requirement B7) */}
        {showDisputeModal && (
          <SheetDialog title="Dispute expense" onClose={() => setShowDisputeModal(false)}>
            <div className="space-y-4 p-5">
              <h2 className="text-primary text-lg font-bold">Dispute expense</h2>
              <p className="text-secondary text-sm">
                Select a reason why you are disputing this expense:
              </p>
              <div className="space-y-2">
                {DISPUTE_CATEGORIES.map((cat) => (
                  <label
                    key={cat}
                    className="text-primary flex cursor-pointer items-center gap-2.5 text-sm"
                  >
                    <input
                      type="radio"
                      name="disputeCategory"
                      value={cat}
                      checked={disputeCategory === cat}
                      onChange={() => setDisputeCategory(cat)}
                      className="accent-[rgb(var(--color-accent))]"
                    />
                    <span>{cat}</span>
                  </label>
                ))}
              </div>
              <div>
                <label htmlFor="dispute-reason-input" className="text-muted mb-1 block text-xs">
                  Reason for dispute <span className="text-[rgb(var(--color-negative))]">*</span>
                </label>
                <textarea
                  id="dispute-reason-input"
                  value={disputeReason}
                  onChange={(e) => setDisputeReason(e.target.value)}
                  className="input min-h-[80px] w-full text-sm"
                  placeholder="Explain what needs to be corrected (minimum 3 characters)..."
                  maxLength={500}
                />
                <p className="text-muted mt-1 text-[11px]">
                  Provide a specific explanation so other participants understand why this expense
                  is disputed.
                </p>
              </div>
              {approvalError && <ErrorMessage message={approvalError} />}
              <div className="flex gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setShowDisputeModal(false)}
                  className="btn-secondary flex-1"
                  disabled={disputing}
                >
                  Cancel
                </button>
                <button
                  type="button"
                  onClick={() => void handleDispute()}
                  className="btn-danger inline-flex flex-1 items-center justify-center gap-1.5"
                  disabled={disputing || !disputeCategory || disputeReason.trim().length < 3}
                >
                  {disputing ? <Spinner size={16} /> : null} Submit dispute
                </button>
              </div>
            </div>
          </SheetDialog>
        )}

        {/* Final Confirmation Modal (Requirement C2) */}
        {showConfirmedModal && (
          <SheetDialog title="Expense confirmed" onClose={() => setShowConfirmedModal(false)}>
            <div className="p-6 text-center">
              <div className="mx-auto mb-4 flex h-14 w-14 items-center justify-center rounded-full bg-[rgb(var(--color-positive)/0.12)] text-[rgb(var(--color-positive))]">
                <CheckCircle2 size={32} />
              </div>
              <h2 className="text-primary text-xl font-bold">Expense confirmed</h2>
              <p className="text-secondary mt-2 text-sm">
                All required participants have approved this expense. Confirmed balances have been
                updated.
              </p>
              <div className="mt-6 flex flex-col gap-2.5 sm:flex-row sm:justify-center">
                <button
                  type="button"
                  onClick={() => navigate('/friends')}
                  className="btn-primary w-full px-6 py-2.5 text-sm font-medium sm:w-auto"
                >
                  View Balances
                </button>
                <button
                  type="button"
                  onClick={() => setShowConfirmedModal(false)}
                  className="btn-secondary w-full px-6 py-2.5 text-sm font-medium sm:w-auto"
                >
                  Done
                </button>
              </div>
            </div>
          </SheetDialog>
        )}
      </div>
    </div>
  );
}
