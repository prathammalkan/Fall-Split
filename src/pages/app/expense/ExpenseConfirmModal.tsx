import { useState } from 'react';
import { Camera, Repeat } from 'lucide-react';
import { formatINR } from '../../../lib/formatINR';
import { compressReceiptImage, type CompressedReceiptImage } from '../../../lib/receiptImage';
import { SheetDialog } from '../../../components/ui/SheetDialog';
import { Spinner } from '../../../components/ui/Spinner';
import { ErrorMessage } from '../../../components/ui/ErrorMessage';
import type { RecurringFrequency } from '../../../types';

const RECURRING_FREQUENCIES: { value: RecurringFrequency; label: string }[] = [
  { value: 'weekly', label: 'Weekly' },
  { value: 'biweekly', label: 'Biweekly' },
  { value: 'monthly', label: 'Monthly' },
  { value: 'yearly', label: 'Yearly' },
];

export interface ExpenseConfirmModalProps {
  title: string;
  effectiveTotalPaise: number;
  splitMethod: string;
  itemizedResult: {
    itemSubtotalPaise: number;
    discountPaise: number;
    taxPaise: number;
    tipPaise: number;
  } | null;
  payers: Array<{ userId: string; displayName: string; amountPaise: number }>;
  userSharePaise: number;
  hasOtherParticipants: boolean;
  receiptFile: File | null;
  receiptPreviewUrl: string | null;
  receiptError: string | null;
  onReceiptFileChange: (event: React.ChangeEvent<HTMLInputElement>) => void;
  onClearReceipt: () => void;
  repeatEnabled: boolean;
  repeatFrequency: RecurringFrequency;
  nextRunDate: string;
  onToggleRepeat: (enabled: boolean) => void;
  onChangeRepeatFrequency: (freq: RecurringFrequency) => void;
  saving: boolean;
  error: string | null;
  onClose: () => void;
  onConfirm: (options?: {
    compressedReceipt?: CompressedReceiptImage | null;
    receiptCompressionFailed?: boolean;
  }) => Promise<boolean>;
}

export function ExpenseConfirmModal({
  title,
  effectiveTotalPaise,
  splitMethod,
  itemizedResult,
  payers,
  userSharePaise,
  hasOtherParticipants,
  receiptFile,
  receiptPreviewUrl,
  receiptError,
  onReceiptFileChange,
  onClearReceipt,
  repeatEnabled,
  repeatFrequency,
  nextRunDate,
  onToggleRepeat,
  onChangeRepeatFrequency,
  saving,
  error,
  onClose,
  onConfirm,
}: ExpenseConfirmModalProps) {
  const [compressing, setCompressing] = useState(false);
  const isItemized = splitMethod === 'itemized';
  const isBusy = saving || compressing;

  const handleConfirmClick = async () => {
    let compressedReceipt: CompressedReceiptImage | null = null;
    let receiptCompressionFailed = false;
    const isOnline = typeof navigator === 'undefined' || navigator.onLine !== false;

    if (receiptFile && isOnline) {
      setCompressing(true);
      try {
        compressedReceipt = await compressReceiptImage(receiptFile);
      } catch {
        receiptCompressionFailed = true;
      } finally {
        setCompressing(false);
      }
    }

    const saved = await onConfirm({ compressedReceipt, receiptCompressionFailed });
    if (saved) {
      onClose();
    }
  };

  return (
    <SheetDialog title="Confirm expense submission" onClose={() => !isBusy && onClose()}>
      <div className="space-y-4 p-5">
        <h2 className="text-primary text-lg font-bold">Confirm expense</h2>
        <div className="space-y-2.5 rounded-xl border border-[rgb(var(--color-border))] bg-[rgb(var(--color-bg-secondary))] p-4">
          <div className="flex items-center justify-between">
            <span className="text-muted text-xs">Title</span>
            <span className="text-primary text-sm font-semibold">{title.trim()}</span>
          </div>
          <div className="flex items-center justify-between">
            <span className="text-muted text-xs">Total Amount</span>
            <span className="text-primary text-base font-bold tabular-nums">
              {formatINR(effectiveTotalPaise)}
            </span>
          </div>
          {isItemized && itemizedResult && (
            <div className="border-app space-y-1 border-t pt-2 text-xs">
              <div className="flex justify-between">
                <span className="text-muted">Items subtotal</span>
                <span className="text-secondary tabular-nums">
                  {formatINR(itemizedResult.itemSubtotalPaise)}
                </span>
              </div>
              {itemizedResult.discountPaise > 0 && (
                <div className="flex justify-between">
                  <span className="text-muted">Discount</span>
                  <span className="text-[rgb(var(--color-positive))] tabular-nums">
                    -{formatINR(itemizedResult.discountPaise)}
                  </span>
                </div>
              )}
              {itemizedResult.taxPaise > 0 && (
                <div className="flex justify-between">
                  <span className="text-muted">Tax / GST</span>
                  <span className="text-secondary tabular-nums">
                    +{formatINR(itemizedResult.taxPaise)}
                  </span>
                </div>
              )}
              {itemizedResult.tipPaise > 0 && (
                <div className="flex justify-between">
                  <span className="text-muted">Tip / Service Charge</span>
                  <span className="text-secondary tabular-nums">
                    +{formatINR(itemizedResult.tipPaise)}
                  </span>
                </div>
              )}
            </div>
          )}
          <div className="border-app space-y-1 border-t pt-2">
            <span className="text-muted block text-xs">Paid by</span>
            {payers.map((payer) => (
              <div key={payer.userId} className="flex items-center justify-between text-xs">
                <span className="text-primary font-medium">{payer.displayName}</span>
                <span className="text-secondary font-semibold tabular-nums">
                  {formatINR(payer.amountPaise)}
                </span>
              </div>
            ))}
          </div>
          <div className="border-app flex items-center justify-between border-t pt-2">
            <span className="text-muted text-xs">Your Share</span>
            <span className="text-primary text-sm font-semibold tabular-nums">
              {formatINR(userSharePaise)}
            </span>
          </div>
          <div className="flex items-center justify-between">
            <span className="text-muted text-xs">Split Method</span>
            <span className="text-secondary text-xs font-medium uppercase">{splitMethod}</span>
          </div>
        </div>

        <p className="text-muted text-xs">
          {hasOtherParticipants
            ? 'This expense will be created in pending approval state. Other participants must review and approve their shares before it affects confirmed balances.'
            : 'You are the sole participant. This expense will be confirmed immediately.'}
        </p>

        {/* Receipt Photo Attachment */}
        <div className="rounded-xl border border-[rgb(var(--color-border))] bg-[rgb(var(--color-bg-secondary))] p-3">
          <div className="flex items-center justify-between gap-2">
            <label
              htmlFor="expense-confirm-receipt-input"
              className="text-primary flex cursor-pointer items-center gap-2 text-sm font-medium"
            >
              <Camera size={16} className="text-[rgb(var(--color-accent))]" aria-hidden="true" />
              <span>Attach receipt</span>
            </label>
            <input
              id="expense-confirm-receipt-input"
              type="file"
              accept="image/jpeg,image/png,image/webp"
              onChange={onReceiptFileChange}
              className="sr-only"
            />
            {receiptFile ? (
              <button
                type="button"
                onClick={onClearReceipt}
                className="text-muted text-xs hover:underline"
              >
                Remove
              </button>
            ) : (
              <label
                htmlFor="expense-confirm-receipt-input"
                className="chip cursor-pointer text-xs font-medium"
              >
                Choose image
              </label>
            )}
          </div>
          {receiptFile && (
            <div className="mt-2 flex items-center gap-2.5">
              {receiptPreviewUrl && (
                <img
                  src={receiptPreviewUrl}
                  alt="Receipt preview"
                  className="h-10 w-10 rounded-lg border border-[rgb(var(--color-border))] object-cover"
                />
              )}
              <div className="min-w-0 flex-1">
                <p className="text-primary truncate text-xs font-medium">{receiptFile.name}</p>
                <p className="text-muted text-[11px]">
                  {Math.max(1, Math.round(receiptFile.size / 1024))} KB · Compressed on save
                </p>
              </div>
              <span className="badge-positive rounded-full px-2 py-0.5 text-[11px] font-medium">
                Ready
              </span>
            </div>
          )}
          {receiptError && (
            <p className="mt-2 text-xs text-[rgb(var(--color-negative))]">{receiptError}</p>
          )}
        </div>

        {/* Recurring Expense Toggle */}
        <div className="rounded-xl border border-[rgb(var(--color-border))] bg-[rgb(var(--color-bg-secondary))] p-3">
          <label
            htmlFor="confirm-repeat-bill"
            className={`flex items-center justify-between gap-2 ${isItemized ? 'cursor-not-allowed opacity-60' : 'cursor-pointer'}`}
          >
            <span className="text-primary flex items-center gap-2 text-sm font-medium">
              <Repeat size={16} className="text-[rgb(var(--color-accent))]" aria-hidden="true" />
              Repeat bill
            </span>
            <input
              id="confirm-repeat-bill"
              type="checkbox"
              checked={!isItemized && repeatEnabled}
              disabled={isItemized}
              onChange={(e) => onToggleRepeat(e.target.checked)}
              aria-label="Repeat bill"
            />
          </label>
          {isItemized ? (
            <p className="text-muted mt-1.5 text-[11px]">
              Recurring schedules support equal, exact, %, share, or +/- adjustment splits.
            </p>
          ) : (
            repeatEnabled && (
              <div className="mt-3 space-y-2">
                <div className="grid grid-cols-4 gap-1.5">
                  {RECURRING_FREQUENCIES.map((freq) => (
                    <button
                      key={freq.value}
                      type="button"
                      aria-pressed={repeatFrequency === freq.value}
                      onClick={() => onChangeRepeatFrequency(freq.value)}
                      className={`rounded-lg px-2 py-1.5 text-xs font-medium transition-colors ${
                        repeatFrequency === freq.value
                          ? 'bg-[rgb(var(--color-accent))] text-white'
                          : 'bg-tertiary text-secondary'
                      }`}
                    >
                      {freq.label}
                    </button>
                  ))}
                </div>
                <p className="text-muted text-[11px]">Next cycle: {nextRunDate}</p>
              </div>
            )
          )}
        </div>

        {error && <ErrorMessage message={error} />}

        <div className="flex gap-2 pt-2">
          <button
            type="button"
            onClick={onClose}
            className="btn-secondary flex-1"
            disabled={isBusy}
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={() => void handleConfirmClick()}
            className="btn-primary inline-flex flex-1 items-center justify-center gap-2"
            disabled={isBusy}
          >
            {isBusy ? <Spinner size={16} /> : null}
            Confirm & Submit
          </button>
        </div>
      </div>
    </SheetDialog>
  );
}
