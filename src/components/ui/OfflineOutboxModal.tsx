import { useCallback, useEffect, useState } from 'react';
import { AlertCircle, Clock, RefreshCw, Trash2, X } from 'lucide-react';
import { useAuth } from '../../context/AuthContext';
import { formatINR } from '../../lib/formatINR';
import { deleteOperation, getAllOperations, retryOperation } from '../../lib/offlineQueue';
import type { OutboxOperation } from '../../types';
import { SheetDialog } from './SheetDialog';
import { Spinner } from './Spinner';

interface OfflineOutboxModalProps {
  open: boolean;
  isOnline: boolean;
  onClose: () => void;
  onSyncNow: () => Promise<void>;
  onQueueUpdated: () => Promise<void>;
}

interface ParsedOpSummary {
  ownerId: string | null;
  title: string;
  amountPaise: number;
  expenseDate: string;
  splitMethod: string;
}

function readOpSummary(op: OutboxOperation): ParsedOpSummary {
  const payload =
    typeof op.payload === 'object' && op.payload !== null
      ? (op.payload as Record<string, unknown>)
      : {};
  const ownerId =
    typeof payload.creator_id === 'string'
      ? payload.creator_id
      : typeof payload.creatorId === 'string'
        ? payload.creatorId
        : null;
  const amountPaise =
    typeof payload.amount_paise === 'number'
      ? payload.amount_paise
      : typeof payload.amountPaise === 'number'
        ? payload.amountPaise
        : 0;
  const expenseDate =
    typeof payload.expense_date === 'string'
      ? payload.expense_date
      : typeof payload.expenseDate === 'string'
        ? payload.expenseDate
        : 'No date';
  const splitMethod =
    typeof payload.split_method === 'string'
      ? payload.split_method
      : typeof payload.splitMethod === 'string'
        ? payload.splitMethod
        : 'equal';
  return {
    ownerId,
    title: typeof payload.title === 'string' && payload.title ? payload.title : 'Shared expense',
    amountPaise,
    expenseDate,
    splitMethod,
  };
}

function readConflictReason(op: OutboxOperation): string | null {
  if (typeof op.conflictInfo === 'object' && op.conflictInfo !== null) {
    const reason = (op.conflictInfo as Record<string, unknown>).reason;
    if (typeof reason === 'string' && reason.trim()) return reason;
  }
  return typeof op.lastError === 'string' && op.lastError.trim() ? op.lastError : null;
}

export function OfflineOutboxModal({
  open,
  isOnline,
  onClose,
  onSyncNow,
  onQueueUpdated,
}: OfflineOutboxModalProps) {
  const { user } = useAuth();
  const [operations, setOperations] = useState<OutboxOperation[]>([]);
  const [loading, setLoading] = useState(true);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [syncingAll, setSyncingAll] = useState(false);

  const loadOperations = useCallback(async () => {
    if (!user) {
      setOperations([]);
      setLoading(false);
      return;
    }
    setLoading(true);
    try {
      const all = await getAllOperations();
      const userOps = all
        .filter((op) => readOpSummary(op).ownerId === user.id && op.state !== 'synced')
        .sort((a, b) => b.createdAt - a.createdAt);
      setOperations(userOps);
    } finally {
      setLoading(false);
    }
  }, [user]);

  useEffect(() => {
    if (!open) return;
    void Promise.resolve().then(() => loadOperations());
  }, [open, loadOperations]);

  if (!open) return null;

  const handleRetryOne = async (id: string) => {
    setBusyId(id);
    try {
      await retryOperation(id);
      if (isOnline) {
        await onSyncNow();
      }
      await onQueueUpdated();
      await loadOperations();
    } finally {
      setBusyId(null);
    }
  };

  const handleDiscardOne = async (id: string) => {
    setBusyId(id);
    try {
      await deleteOperation(id);
      await onQueueUpdated();
      await loadOperations();
    } finally {
      setBusyId(null);
    }
  };

  const handleSyncAll = async () => {
    setSyncingAll(true);
    try {
      await onSyncNow();
      await onQueueUpdated();
      await loadOperations();
    } finally {
      setSyncingAll(false);
    }
  };

  return (
    <SheetDialog title="Offline queue and outbox" onClose={onClose}>
      <div className="space-y-4 p-5">
        <div className="flex items-center justify-between gap-2">
          <div>
            <h2 className="text-primary text-lg font-bold">Offline Outbox</h2>
            <p className="text-muted text-xs">
              Review saved expenses waiting to sync or needing your attention.
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="btn-ghost rounded-full p-2"
            aria-label="Close offline outbox"
          >
            <X size={18} />
          </button>
        </div>

        {loading ? (
          <div className="flex justify-center py-8">
            <Spinner size={24} />
          </div>
        ) : operations.length === 0 ? (
          <div className="card py-8 text-center">
            <p className="text-primary text-sm font-medium">Outbox is empty</p>
            <p className="text-muted mt-1 text-xs">
              All offline expenses have been synced cleanly.
            </p>
          </div>
        ) : (
          <div className="space-y-3">
            {operations.map((op) => {
              const summary = readOpSummary(op);
              const reason = readConflictReason(op);
              const isConflict = op.state === 'conflict';
              const isFailed = op.state === 'failed';
              const busy = busyId === op.id || syncingAll;

              return (
                <div
                  key={op.id}
                  className="rounded-2xl border border-[var(--surface-glass-border)] bg-[rgb(var(--color-bg-tertiary)/0.45)] p-3.5"
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0 flex-1">
                      <p className="text-primary truncate text-sm font-semibold">{summary.title}</p>
                      <p className="text-muted mt-0.5 text-xs">
                        {summary.expenseDate} · {summary.splitMethod}
                      </p>
                    </div>
                    <div className="flex-shrink-0 text-right">
                      <p className="text-primary text-sm font-bold tabular-nums">
                        {formatINR(summary.amountPaise)}
                      </p>
                      <span
                        className={
                          isConflict
                            ? 'badge-negative mt-0.5 text-[10px]'
                            : isFailed
                              ? 'badge-pending mt-0.5 text-[10px]'
                              : 'badge-neutral mt-0.5 text-[10px]'
                        }
                      >
                        {isConflict ? 'Needs attention' : isFailed ? 'Retrying' : 'Queued'}
                      </span>
                    </div>
                  </div>

                  {reason ? (
                    <p
                      className="mt-2 flex items-start gap-1.5 text-xs text-[rgb(var(--color-negative))]"
                      role="status"
                    >
                      <AlertCircle size={14} className="mt-0.5 flex-shrink-0" aria-hidden="true" />
                      <span>{reason}</span>
                    </p>
                  ) : (
                    <p className="text-muted mt-2 flex items-center gap-1.5 text-xs">
                      <Clock size={12} aria-hidden="true" />
                      <span>Saved locally · Attempt {op.retryCount + 1}</span>
                    </p>
                  )}

                  <div className="mt-3 flex flex-wrap gap-2">
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void handleRetryOne(op.id)}
                      className="btn-secondary flex-1 px-3 py-1.5 text-xs"
                    >
                      <RefreshCw size={13} className={busy ? 'animate-spin' : ''} />
                      {isConflict ? 'Try again' : isOnline ? 'Sync now' : 'Re-queue'}
                    </button>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void handleDiscardOne(op.id)}
                      className="btn-ghost px-3 py-1.5 text-xs text-[rgb(var(--color-negative))]"
                    >
                      <Trash2 size={13} /> Discard
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}

        {operations.some((op) => op.state !== 'conflict') && isOnline && (
          <button
            type="button"
            disabled={syncingAll}
            onClick={() => void handleSyncAll()}
            className="btn-primary w-full"
          >
            {syncingAll ? <Spinner size={16} /> : <RefreshCw size={16} />}
            Sync queued items now
          </button>
        )}
      </div>
    </SheetDialog>
  );
}
