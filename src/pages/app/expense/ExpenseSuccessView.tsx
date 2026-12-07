import { CheckCircle2 } from 'lucide-react';
import { formatINR } from '../../../lib/formatINR';
import { PageHeader } from '../../../components/layout/PageHeader';
import type { RecurringFrequency } from '../../../types';

export interface ExpenseSubmissionSuccessData {
  id: string;
  title: string;
  totalPaise: number;
  userSharePaise: number;
  isOfflineQueued?: boolean;
  receiptUploaded?: boolean;
  receiptWarning?: string;
  recurringScheduled?: { frequency: RecurringFrequency; nextRunDate: string };
  recurringWarning?: string;
}

export interface ExpenseSuccessViewProps {
  submissionSuccess: ExpenseSubmissionSuccessData;
  onViewExpense: (expenseId: string) => void;
  onDone: () => void;
}

export function ExpenseSuccessView({
  submissionSuccess,
  onViewExpense,
  onDone,
}: ExpenseSuccessViewProps) {
  return (
    <div className="bg-app flex min-h-[100dvh] flex-col">
      <PageHeader title={submissionSuccess.isOfflineQueued ? 'Offline queue' : 'New expense'} />
      <div className="mx-auto flex w-full max-w-md flex-1 flex-col justify-center p-6 text-center">
        <div className="card-elevated rounded-3xl p-6">
          <div className="mx-auto mb-4 flex h-14 w-14 items-center justify-center rounded-full bg-[rgb(var(--color-positive)/0.14)] text-[rgb(var(--color-positive))]">
            <CheckCircle2 size={30} aria-hidden="true" />
          </div>
          <h2 className="text-primary text-xl font-bold tracking-tight">
            {submissionSuccess.isOfflineQueued ? 'Saved offline' : 'Expense added'}
          </h2>
          <p className="text-primary mt-2 text-base font-semibold tabular-nums">
            {submissionSuccess.title} — {formatINR(submissionSuccess.totalPaise)}
          </p>
          <p className="text-muted mt-1 text-sm tabular-nums">
            Your share — {formatINR(submissionSuccess.userSharePaise)}
          </p>
          <p className="text-secondary mt-3 text-xs leading-relaxed">
            {submissionSuccess.isOfflineQueued
              ? 'Stored safely on your device and will sync automatically when you reconnect.'
              : 'Balances updated across everyone in this split.'}
          </p>
          {submissionSuccess.receiptUploaded && (
            <p className="mt-2.5 text-xs font-medium text-[rgb(var(--color-positive))]">
              ✓ Receipt photo attached
            </p>
          )}
          {submissionSuccess.receiptWarning && (
            <p className="mt-2.5 text-xs text-[rgb(var(--color-pending))]">
              {submissionSuccess.receiptWarning}
            </p>
          )}
          {submissionSuccess.recurringScheduled && (
            <p className="mt-2.5 text-xs font-medium text-[rgb(var(--color-positive))]">
              ✓ Repeats {submissionSuccess.recurringScheduled.frequency} (next:{' '}
              {submissionSuccess.recurringScheduled.nextRunDate})
            </p>
          )}
          {submissionSuccess.recurringWarning && (
            <p className="mt-2.5 text-xs text-[rgb(var(--color-pending))]">
              {submissionSuccess.recurringWarning}
            </p>
          )}
          <div className="mt-6 flex flex-col gap-2.5 sm:flex-row sm:justify-center">
            {!submissionSuccess.isOfflineQueued && (
              <button
                type="button"
                onClick={() => onViewExpense(submissionSuccess.id)}
                className="btn-primary w-full sm:flex-1"
              >
                View Expense
              </button>
            )}
            <button
              type="button"
              onClick={onDone}
              className={`${submissionSuccess.isOfflineQueued ? 'btn-primary' : 'btn-secondary'} w-full sm:flex-1`}
            >
              Done
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
