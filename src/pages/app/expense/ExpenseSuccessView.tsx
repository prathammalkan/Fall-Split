import { CheckCircle2, MessageCircle, Share2 } from 'lucide-react';
import { formatINR } from '../../../lib/formatINR';
import { shareLinkOrText } from '../../../lib/platform';
import { buildWhatsAppUrl } from '../../../lib/contacts';
import { PageHeader } from '../../../components/layout/PageHeader';
import type { RecurringFrequency } from '../../../types';

export interface ExpenseClaimInviteItem {
  guestId: string;
  guestName: string;
  sharePaise: number;
  paidByOwner: boolean;
  contactHint: string | null;
  inviteUrl: string | null;
}

export interface ExpenseSubmissionSuccessData {
  id: string;
  title: string;
  totalPaise: number;
  userSharePaise: number;
  isOfflineQueued?: boolean;
  isGuestLedgerOnly?: boolean;
  receiptUploaded?: boolean;
  receiptWarning?: string;
  recurringScheduled?: { frequency: RecurringFrequency; nextRunDate: string };
  recurringWarning?: string;
  claimInvites?: ExpenseClaimInviteItem[];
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
  const canViewExpense =
    !submissionSuccess.isOfflineQueued && !submissionSuccess.isGuestLedgerOnly;

  const handleShareClaim = async (item: ExpenseClaimInviteItem) => {
    const amountLabel = formatINR(item.sharePaise);
    const directionPhrase = item.paidByOwner
      ? `your share is ${amountLabel}`
      : `you paid and I owe you ${amountLabel}`;
    const text = `Hey ${item.guestName}, I logged "${submissionSuccess.title}" (${formatINR(submissionSuccess.totalPaise)}) on Fall Split — ${directionPhrase}. Tap to connect & auto-add to your ledger:`;
    await shareLinkOrText({
      title: `Split: ${submissionSuccess.title}`,
      text,
      url: item.inviteUrl ?? '',
    });
  };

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

          {submissionSuccess.claimInvites && submissionSuccess.claimInvites.length > 0 && (
            <div className="mt-5 space-y-2.5 rounded-2xl border border-[var(--surface-glass-border)] bg-[rgb(var(--color-bg-tertiary)/0.45)] p-3.5 text-left">
              <p className="text-accent-label text-[11px] font-semibold tracking-[0.06em] uppercase">
                Send bill &amp; 1-tap claim link
              </p>
              {submissionSuccess.claimInvites.map((item) => {
                const amountLabel = formatINR(item.sharePaise);
                const msg = item.inviteUrl
                  ? `Hey ${item.guestName}, I split "${submissionSuccess.title}" (${formatINR(submissionSuccess.totalPaise)}) on Fall Split (${item.paidByOwner ? `share ${amountLabel}` : `you paid`}). Tap to view & sync: ${item.inviteUrl}`
                  : `Hey ${item.guestName}, I added "${submissionSuccess.title}" (${amountLabel} share) on Fall Split.`;
                const waUrl = buildWhatsAppUrl(msg, item.contactHint);
                return (
                  <div key={item.guestId} className="space-y-2">
                    <div className="flex items-center justify-between gap-2 text-xs">
                      <span className="text-primary truncate font-semibold">{item.guestName}</span>
                      <span className="text-muted tabular-nums">{amountLabel}</span>
                    </div>
                    <div className="grid grid-cols-2 gap-2">
                      <a
                        href={waUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="btn-secondary min-h-8 gap-1.5 rounded-xl px-2.5 py-1.5 text-xs"
                      >
                        <MessageCircle
                          size={14}
                          className="text-[rgb(var(--color-positive))]"
                          aria-hidden="true"
                        />
                        WhatsApp
                      </a>
                      <button
                        type="button"
                        onClick={() => void handleShareClaim(item)}
                        className="btn-secondary min-h-8 gap-1.5 rounded-xl px-2.5 py-1.5 text-xs"
                      >
                        <Share2 size={14} aria-hidden="true" />
                        Share bill
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}

          <div className="mt-6 flex flex-col gap-2.5 sm:flex-row sm:justify-center">
            {canViewExpense && (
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
              className={`${!canViewExpense ? 'btn-primary' : 'btn-secondary'} w-full sm:flex-1`}
            >
              Done
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
