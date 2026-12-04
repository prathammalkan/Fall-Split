import { CheckCircle2 } from 'lucide-react';
import { formatINR } from '../../../lib/formatINR';
import { PageHeader } from '../../../components/layout/PageHeader';
import type { RecurringFrequency } from '../../../types';

export interface ExpenseSubmissionSuccessData {
  id: string;
  title: string;
  totalPaise: number;
  userSharePaise: number;
  isPendingApproval: boolean;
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
      <PageHeader title="Expense submitted" />
      <div className="mx-auto flex w-full max-w-md flex-1 flex-col justify-center p-6 text-center">
        <div className="mx-auto mb-4 flex h-14 w-14 items-center justify-center rounded-full bg-[rgb(var(--color-accent)/0.12)] text-[rgb(var(--color-accent))]">
          <CheckCircle2 size={32} aria-hidden="true" />
        </div>
        <h2 className="text-primary text-xl font-bold">
          {submissionSuccess.isOfflineQueued ? 'Saved offline' : 'Expense submitted'}
        </h2>
        <p className="text-secondary mt-2 text-base font-semibold">
          {submissionSuccess.title} — {formatINR(submissionSuccess.totalPaise)}
        </p>
        <p className="text-muted mt-1 text-sm">
          Your share — {formatINR(submissionSuccess.userSharePaise)}
        </p>
        <div className="mt-4 inline-flex items-center justify-center gap-1.5 self-center rounded-full bg-[rgb(var(--color-pending)/0.15)] px-3 py-1 text-xs font-medium text-[rgb(var(--color-pending))]">
          Status —{' '}
          {submissionSuccess.isOfflineQueued
            ? 'Queued on Device'
            : submissionSuccess.isPendingApproval
              ? 'Pending Approval'
              : 'Confirmed'}
        </div>
        <p className="text-secondary mt-3 text-sm">
          {submissionSuccess.isOfflineQueued
            ? 'Stored safely on your device and will sync automatically when you reconnect.'
            : submissionSuccess.isPendingApproval
              ? 'Waiting for the other required participants to approve.'
              : 'All required participants have approved this expense.'}
        </p>
        {submissionSuccess.receiptUploaded && (
          <p className="mt-2 text-xs text-[rgb(var(--color-positive))]">✓ Receipt photo attached</p>
        )}
        {submissionSuccess.receiptWarning && (
          <p className="mt-2 text-xs text-[rgb(var(--color-pending))]">
            {submissionSuccess.receiptWarning}
          </p>
        )}
        {submissionSuccess.recurringScheduled && (
          <p className="mt-2 text-xs text-[rgb(var(--color-positive))]">
            ✓ Repeats {submissionSuccess.recurringScheduled.frequency} (next:{' '}
            {submissionSuccess.recurringScheduled.nextRunDate})
          </p>
        )}
        {submissionSuccess.recurringWarning && (
          <p className="mt-2 text-xs text-[rgb(var(--color-pending))]">
            {submissionSuccess.recurringWarning}
          </p>
        )}
        <div className="mt-6 flex flex-col gap-2.5 sm:flex-row sm:justify-center">
          {!submissionSuccess.isOfflineQueued && (
            <button
              type="button"
              onClick={() => onViewExpense(submissionSuccess.id)}
              className="btn-primary w-full px-6 py-2.5 text-sm font-medium sm:w-auto"
            >
              View Expense
            </button>
          )}
          <button
            type="button"
            onClick={onDone}
            className={`${submissionSuccess.isOfflineQueued ? 'btn-primary' : 'btn-secondary'} w-full px-6 py-2.5 text-sm font-medium sm:w-auto`}
          >
            Done
          </button>
        </div>
      </div>
    </div>
  );
}
