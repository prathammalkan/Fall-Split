import { useEffect, useState, useCallback, useMemo } from 'react';
import { useNavigate } from 'react-router-dom';
import { Handshake, Plus, Check, X, ExternalLink, AlertCircle, RefreshCw } from 'lucide-react';
import { useAuth } from '../../context/AuthContext';
import { supabase, db } from '../../lib/supabase';
import { readCache, writeCache, invalidateLedgerCaches, CacheKey } from '../../lib/pageCache';
import { buildSafeUpiUrl } from '../../lib/errorMessages';
import { formatINR } from '../../lib/formatINR';
import { isUpiAppLaunchSupported, launchUpiPayment } from '../../lib/platform';
import { PageHeader } from '../../components/layout/PageHeader';
import { Avatar } from '../../components/ui/Avatar';
import { EmptyState } from '../../components/ui/EmptyState';
import { Spinner } from '../../components/ui/Spinner';
import { ErrorMessage } from '../../components/ui/ErrorMessage';
import { PaymentRequestModal } from '../../components/ui/PaymentRequestModal';
import { format } from 'date-fns';

interface Settlement {
  id: string;
  payer_id: string;
  recipient_id: string;
  amount_paise: number;
  currency: string;
  group_id: string | null;
  status: string;
  payment_method: string | null;
  upi_ref: string | null;
  notes: string | null;
  proposed_at: string;
  confirmed_at: string | null;
  cancelled_at: string | null;
  rejected_at: string | null;
  created_at: string;
  updated_at: string;
  payer: { id: string; display_name: string; avatar_url: string | null } | null;
  recipient: { id: string; display_name: string; avatar_url: string | null } | null;
  recipient_upi_id: string | null;
}

const STATUS_LABELS: Record<string, string> = {
  proposed: 'Recorded (legacy)',
  pending: 'Recorded (legacy)',
  confirmed: 'Settled',
  rejected: 'Declined',
  disputed: 'Disputed',
  cancelled: 'Cancelled',
};

const STATUS_CLASSES: Record<string, string> = {
  proposed: 'badge-pending',
  pending: 'badge-pending',
  confirmed: 'badge-positive',
  rejected: 'badge-negative',
  disputed: 'badge-negative',
  cancelled: 'badge-neutral',
};

export function SettlementsPage() {
  const { user } = useAuth();
  const navigate = useNavigate();
  const [settlements, setSettlements] = useState<Settlement[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [actionLoading, setActionLoading] = useState<string | null>(null);
  const [dismissedPendingIds, setDismissedPendingIds] = useState<string[]>([]);
  const [statusFilter, setStatusFilter] = useState<'all' | 'pending' | 'confirmed' | 'closed'>(
    'all'
  );

  const load = useCallback(
    async (forceRefresh = false) => {
      if (!user) return;
      const cached = readCache<Settlement[]>(user.id, CacheKey.settlementsList);
      if (cached.data !== null) {
        setSettlements(cached.data);
        setLoading(false);
        if (!cached.isStale && !forceRefresh) {
          return;
        }
        setRefreshing(true);
      } else {
        setLoading(true);
      }
      setError(null);
      try {
        const [settlementsRes, upiRes] = await Promise.all([
          supabase
            .from('settlements')
            .select(
              `*, payer:payer_id (id, display_name, avatar_url), recipient:recipient_id (id, display_name, avatar_url)`
            )
            .or(`payer_id.eq.${user.id},recipient_id.eq.${user.id}`)
            .order('created_at', { ascending: false }),
          db.rpc('get_settlement_recipient_upis'),
        ]);
        if (settlementsRes.error) {
          if (cached.data === null) {
            setError('Could not load settlements. Please try again.');
          }
        } else if (upiRes.error) {
          if (cached.data === null) {
            setError('Could not load settlement payment details. Please try again.');
          }
        } else {
          const upiRows = (upiRes.data ?? []) as { settlement_id: string; upi_id: string | null }[];
          const upiBySettlementId = new Map(
            (upiRows ?? []).map((row) => [row.settlement_id, row.upi_id])
          );
          const settlementRows = (settlementsRes.data ?? []) as unknown as Settlement[];
          const enriched = settlementRows.map((row) => ({
            ...row,
            recipient_upi_id: upiBySettlementId.get(row.id) ?? null,
          }));
          setSettlements(enriched);
          writeCache(user.id, CacheKey.settlementsList, enriched);
        }
      } catch {
        if (cached.data === null) {
          setError('Could not load settlements. Please try again.');
        }
      } finally {
        setLoading(false);
        setRefreshing(false);
      }
    },
    [user]
  );

  useEffect(() => {
    void Promise.resolve().then(() => load());
  }, [load]);

  const filteredSettlements = useMemo(() => {
    if (statusFilter === 'all') return settlements;
    if (statusFilter === 'pending') {
      return settlements.filter((s) => s.status === 'proposed' || s.status === 'pending');
    }
    if (statusFilter === 'confirmed') {
      return settlements.filter((s) => s.status === 'confirmed');
    }
    return settlements.filter(
      (s) => s.status === 'rejected' || s.status === 'disputed' || s.status === 'cancelled'
    );
  }, [settlements, statusFilter]);

  const pendingIncoming = settlements.filter(
    (settlement) =>
      settlement.recipient_id === user?.id &&
      (settlement.status === 'proposed' || settlement.status === 'pending')
  );
  const modalSettlement =
    pendingIncoming.find((settlement) => !dismissedPendingIds.includes(settlement.id)) ?? null;

  const closePendingModal = () => {
    if (!modalSettlement) return;
    setDismissedPendingIds((prev) =>
      prev.includes(modalSettlement.id) ? prev : [...prev, modalSettlement.id]
    );
  };

  const handleIncomingAction = async (id: string, action: 'confirm' | 'reject') => {
    const succeeded =
      action === 'confirm' ? await confirmSettlement(id) : await rejectSettlement(id);
    if (succeeded) {
      setDismissedPendingIds((prev) => (prev.includes(id) ? prev : [...prev, id]));
    }
  };

  const confirmSettlement = async (id: string): Promise<boolean> => {
    if (!user) return false;
    setActionLoading(id);
    setError(null);
    try {
      const { error: updateErr } = await db.rpc('respond_to_settlement', {
        p_settlement_id: id,
        p_action: 'confirm',
      });
      if (updateErr) {
        setError('Could not confirm this payment. The other party may have already cancelled it.');
        return false;
      }
      invalidateLedgerCaches(user.id);
      void load(true);
      return true;
    } catch {
      setError('Could not confirm this payment. Please try again.');
      return false;
    } finally {
      setActionLoading(null);
    }
  };

  const rejectSettlement = async (id: string): Promise<boolean> => {
    if (!user) return false;
    setActionLoading(id);
    setError(null);
    try {
      const { error: updateErr } = await db.rpc('respond_to_settlement', {
        p_settlement_id: id,
        p_action: 'reject',
      });
      if (updateErr) {
        setError('Could not decline this settlement.');
        return false;
      }
      invalidateLedgerCaches(user.id);
      void load(true);
      return true;
    } catch {
      setError('Could not decline this settlement. Please try again.');
      return false;
    } finally {
      setActionLoading(null);
    }
  };

  const cancelSettlement = async (id: string) => {
    if (!user) return;
    setActionLoading(id);
    setError(null);
    try {
      const { error: updateErr } = await db.rpc('cancel_settlement', {
        p_settlement_id: id,
      });
      if (updateErr) {
        setError('Could not cancel this settlement.');
        return;
      }
      invalidateLedgerCaches(user.id);
      void load(true);
    } catch {
      setError('Could not cancel this settlement. Please try again.');
    } finally {
      setActionLoading(null);
    }
  };

  return (
    <div>
      {modalSettlement && (
        <PaymentRequestModal
          open={Boolean(modalSettlement)}
          payerName={modalSettlement.payer?.display_name ?? 'Deleted User'}
          recipientName={modalSettlement.recipient?.display_name ?? 'Deleted User'}
          amountPaise={modalSettlement.amount_paise}
          relatedLabel={modalSettlement.notes ?? 'Payment request'}
          dateTime={modalSettlement.created_at}
          statusLabel={STATUS_LABELS[modalSettlement.status] ?? modalSettlement.status}
          variant="incoming"
          loading={actionLoading === modalSettlement.id}
          onClose={closePendingModal}
          onConfirm={() => {
            void handleIncomingAction(modalSettlement.id, 'confirm');
          }}
          onReject={() => {
            void handleIncomingAction(modalSettlement.id, 'reject');
          }}
          onReviewDetails={() => {
            closePendingModal();
          }}
          confirmLabel="Confirm received"
          rejectLabel="Not received"
        />
      )}

      <PageHeader
        title="Settlements"
        subtitle={refreshing ? 'Refreshing…' : undefined}
        back
        actions={
          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={() => void load(true)}
              className="btn-ghost min-h-10 rounded-full p-2"
              aria-label="Refresh settlements"
              disabled={refreshing}
            >
              <RefreshCw size={18} className={refreshing ? 'animate-spin' : ''} />
            </button>
            <button
              onClick={() => navigate('/friends')}
              className="btn-ghost rounded-full p-2"
              aria-label="Settle up with a friend"
              title="Settle up with a friend"
            >
              <Plus size={20} />
            </button>
          </div>
        }
      />
      <div className="page-content pt-4">
        {error && <ErrorMessage message={error} retry={() => void load(true)} />}

        {settlements.length > 0 && (
          <div className="mb-4 flex flex-wrap gap-2">
            {(
              [
                { value: 'all', label: 'All' },
                ...(settlements.some((s) => s.status === 'proposed' || s.status === 'pending')
                  ? ([{ value: 'pending', label: 'Pending' }] as const)
                  : []),
                { value: 'confirmed', label: 'Settled' },
                { value: 'closed', label: 'Declined / Cancelled' },
              ] as const
            ).map((tab) => (
              <button
                key={tab.value}
                type="button"
                onClick={() => setStatusFilter(tab.value)}
                className={`rounded-full px-3.5 py-1.5 text-xs font-semibold transition-all active:scale-96 ${
                  statusFilter === tab.value
                    ? 'bg-[rgb(var(--color-accent))] text-white shadow-xs'
                    : 'bg-tertiary text-secondary hover:text-primary'
                }`}
              >
                {tab.label}
              </button>
            ))}
          </div>
        )}

        {pendingIncoming.length > 0 && (
          <div className="card mb-3">
            <div className="mb-2 flex items-center justify-between">
              <h2 className="text-primary text-sm font-semibold">Pending payments</h2>
              <span className="badge-pending">{pendingIncoming.length}</span>
            </div>
            <div className="space-y-2">
              {pendingIncoming.slice(0, 3).map((settlement) => (
                <div
                  key={settlement.id}
                  className="flex items-center justify-between gap-3 rounded-lg bg-[rgb(var(--color-pending)/0.06)] px-2.5 py-2"
                >
                  <div className="min-w-0 flex-1">
                    <p className="text-primary truncate text-sm font-medium">
                      {settlement.payer?.display_name ?? 'Deleted User'}
                    </p>
                    <p className="text-muted text-[11px]">
                      {STATUS_LABELS[settlement.status] ?? settlement.status}
                    </p>
                  </div>
                  <p className="text-primary flex-shrink-0 text-sm font-semibold tabular-nums">
                    {formatINR(settlement.amount_paise)}
                  </p>
                </div>
              ))}
            </div>
          </div>
        )}

        {loading ? (
          <div className="flex justify-center py-8">
            <Spinner size={24} />
          </div>
        ) : settlements.length === 0 ? (
          <EmptyState
            icon={Handshake}
            title="No settlements yet"
            description="When you settle a debt with someone, it will appear here. Go to a friend's page and tap 'Settle up' to get started."
          />
        ) : filteredSettlements.length === 0 ? (
          <p className="text-muted py-8 text-center text-sm">
            No settlements match the selected filter.
          </p>
        ) : (
          <div className="space-y-3">
            {filteredSettlements.map((s) => {
              const isPayer = s.payer_id === user?.id;
              const isRecipient = s.recipient_id === user?.id;
              const other = isPayer ? s.recipient : s.payer;
              const otherName = other?.display_name ?? 'Deleted User';
              const canConfirm = isRecipient && (s.status === 'proposed' || s.status === 'pending');
              const canCancel = isPayer && (s.status === 'proposed' || s.status === 'pending');
              const safeUpiUrl = buildSafeUpiUrl(s.recipient_upi_id, s.amount_paise, otherName);
              const isLoading = actionLoading === s.id;

              return (
                <div key={s.id} className="card">
                  <div className="mb-3 flex items-start gap-3">
                    <Avatar src={other?.avatar_url ?? null} name={otherName} size={36} />
                    <div className="min-w-0 flex-1">
                      <p className="text-primary text-sm font-medium">
                        {isPayer ? `You → ${otherName}` : `${otherName} → You`}
                      </p>
                      <p className="text-muted text-xs">
                        {format(new Date(s.created_at), 'MMM d, yyyy')}
                        {s.group_id ? ' · Group settlement' : ''}
                      </p>
                    </div>
                    <div className="flex-shrink-0 text-right">
                      <p className="text-primary text-base font-bold tabular-nums">
                        {formatINR(s.amount_paise)}
                      </p>
                      <span className={STATUS_CLASSES[s.status] ?? 'badge-neutral'}>
                        {STATUS_LABELS[s.status] ?? s.status}
                      </span>
                    </div>
                  </div>

                  {s.notes && <p className="text-muted mb-3 text-xs italic">"{s.notes}"</p>}

                  {/* UPI payment note for payer */}
                  {isPayer && safeUpiUrl && (s.status === 'proposed' || s.status === 'pending') && (
                    <div className="mb-3 rounded-lg border border-[rgb(var(--color-pending)/0.2)] bg-[rgb(var(--color-pending)/0.08)] p-2.5">
                      <div className="flex items-start gap-2">
                        <AlertCircle
                          size={14}
                          className="mt-0.5 flex-shrink-0 text-[rgb(var(--color-pending))]"
                          aria-hidden="true"
                        />
                        <p className="text-muted text-xs">
                          Opening UPI does not automatically confirm payment. The recipient must
                          confirm receipt before your balance updates.
                        </p>
                      </div>
                    </div>
                  )}

                  <div className="flex flex-wrap gap-2">
                    {/* UPI pay button */}
                    {isPayer &&
                      safeUpiUrl &&
                      isUpiAppLaunchSupported() &&
                      (s.status === 'proposed' || s.status === 'pending') && (
                        <button
                          type="button"
                          onClick={() => launchUpiPayment(safeUpiUrl)}
                          className="btn-secondary px-3 py-1.5 text-sm"
                          aria-label={`Pay ${otherName} via UPI`}
                        >
                          <ExternalLink size={14} aria-hidden="true" /> Pay via UPI
                        </button>
                      )}

                    {/* Recipient actions */}
                    {canConfirm && (
                      <>
                        <button
                          onClick={() => void confirmSettlement(s.id)}
                          disabled={isLoading}
                          className="btn-primary flex-1 px-3 py-1.5 text-sm"
                          aria-label={`Confirm you received ${formatINR(s.amount_paise)} from ${otherName}`}
                        >
                          {isLoading ? (
                            <Spinner size={14} />
                          ) : (
                            <Check size={14} aria-hidden="true" />
                          )}
                          Confirm received
                        </button>
                        <button
                          onClick={() => void rejectSettlement(s.id)}
                          disabled={isLoading}
                          className="btn-secondary px-3 py-1.5 text-sm text-[rgb(var(--color-negative))]"
                          aria-label={`Decline this settlement`}
                        >
                          <X size={14} aria-hidden="true" /> Decline
                        </button>
                      </>
                    )}

                    {/* Payer cancel */}
                    {canCancel && (
                      <button
                        onClick={() => void cancelSettlement(s.id)}
                        disabled={isLoading}
                        className="btn-ghost text-muted text-sm"
                        aria-label="Cancel this settlement"
                      >
                        {isLoading ? <Spinner size={14} /> : null}
                        Cancel
                      </button>
                    )}
                  </div>

                  {/* Pending clarification */}
                  {(s.status === 'proposed' || s.status === 'pending') && (
                    <p className="text-muted mt-2 text-[10px]">
                      {isPayer
                        ? `Waiting for ${otherName} to confirm receipt. Your balance will update once confirmed.`
                        : `${otherName} says they paid you. Confirm only when you have received the money.`}
                    </p>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
