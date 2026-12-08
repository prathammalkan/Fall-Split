import { lazy, Suspense, useState } from 'react';
import { Check, Copy, ExternalLink, QrCode, Wallet } from 'lucide-react';
import { SheetDialog } from '../../components/ui/SheetDialog';
import { ErrorMessage } from '../../components/ui/ErrorMessage';
import { Spinner } from '../../components/ui/Spinner';
import { copyTextToClipboard } from '../../lib/clipboard';
import { buildSafeUpiUrl, isValidUpiId } from '../../lib/errorMessages';
import { formatINR, parseINR } from '../../lib/formatINR';
import { isUpiAppLaunchSupported, launchUpiPaymentAsync } from '../../lib/platform';

const QRCode = lazy(() => import('react-qr-code'));

export interface SettleUpSheetProps {
  open: boolean;
  onClose: () => void;
  friendName: string;
  friendUpiId: string | null;
  effectiveNetPaise: number;
  amount: string;
  onAmountChange: (value: string) => void;
  settling: boolean;
  error: string | null;
  onSubmit: () => void;
  isGroupScoped?: boolean;
}

/**
 * Clean 1-tap instant settlement sheet with optional UPI app pay / UPI QR code.
 */
export function SettleUpSheet({
  open,
  onClose,
  friendName,
  friendUpiId,
  effectiveNetPaise,
  amount,
  onAmountChange,
  settling,
  error,
  onSubmit,
  isGroupScoped = false,
}: SettleUpSheetProps) {
  const [showUpiQr, setShowUpiQr] = useState(false);
  const [upiCopied, setUpiCopied] = useState(false);
  const [upiNotice, setUpiNotice] = useState<string | null>(null);

  const outstandingPaise = Math.abs(effectiveNetPaise);
  const halfPaise = Math.round(outstandingPaise / 2);
  const paiseToPay = parseINR(amount) || outstandingPaise;
  const userOwes = effectiveNetPaise < 0;
  const hasValidUpi = userOwes && isValidUpiId(friendUpiId);
  const upiUrl = hasValidUpi ? buildSafeUpiUrl(friendUpiId, paiseToPay, friendName) : null;
  const canLaunchUpi = Boolean(upiUrl && isUpiAppLaunchSupported());

  const handleOpenUpiApp = async () => {
    if (!upiUrl) return;
    setUpiNotice(null);
    const outcome = await launchUpiPaymentAsync(upiUrl);
    if (!outcome.launched && outcome.reason === 'no_upi_app') {
      setShowUpiQr(true);
      setUpiNotice('No UPI app found on this device. Copy the UPI ID or scan the QR below.');
    }
  };

  const handleCopyUpi = async () => {
    if (!friendUpiId) return;
    const ok = await copyTextToClipboard(friendUpiId);
    if (ok) {
      setUpiCopied(true);
      setTimeout(() => setUpiCopied(false), 2000);
    }
  };

  if (!open) return null;

  return (
    <SheetDialog
      onClose={onClose}
      title={userOwes ? `Pay ${friendName}` : `Record payment from ${friendName}`}
    >
      <div className="space-y-4">
        <p className="text-muted text-xs">
          {isGroupScoped
            ? 'This will instantly settle your group balance.'
            : 'This records an instant settlement on both ledgers.'}
        </p>
        <div>
          <label htmlFor="settle-amount-input" className="field-label">
            Amount (INR)
          </label>
          <div className="relative">
            <span className="text-muted pointer-events-none absolute top-1/2 left-4 -translate-y-1/2 text-lg font-semibold">
              ₹
            </span>
            <input
              id="settle-amount-input"
              type="text"
              inputMode="decimal"
              value={amount}
              onChange={(event) => onAmountChange(event.target.value)}
              placeholder="0.00"
              className="input pl-9 text-lg font-semibold tabular-nums"
              autoFocus
            />
          </div>

          {outstandingPaise > 0 && (
            <div className="mt-2.5 flex flex-wrap gap-2">
              {halfPaise > 0 && halfPaise < outstandingPaise && (
                <button
                  type="button"
                  onClick={() => onAmountChange((halfPaise / 100).toFixed(2))}
                  className="chip cursor-pointer text-xs font-medium"
                >
                  Half · {formatINR(halfPaise)}
                </button>
              )}
              <button
                type="button"
                onClick={() => onAmountChange((outstandingPaise / 100).toFixed(2))}
                className="chip cursor-pointer text-xs font-medium"
              >
                Full · {formatINR(outstandingPaise)}
              </button>
            </div>
          )}
        </div>

        {hasValidUpi && friendUpiId && (
          <div className="rounded-2xl border border-[rgb(var(--color-border))] bg-[rgb(var(--color-bg-tertiary)/0.45)] p-3.5">
            <div className="flex items-center justify-between gap-2">
              <div className="min-w-0">
                <p className="text-primary flex items-center gap-1.5 text-xs font-semibold">
                  <Wallet size={14} aria-hidden="true" />
                  Pay via UPI
                </p>
                <p className="text-muted mt-0.5 truncate font-mono text-xs">{friendUpiId}</p>
              </div>
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => void handleCopyUpi()}
                  className="btn-ghost min-h-8 rounded-full px-2.5 text-xs"
                  aria-label="Copy UPI ID"
                >
                  {upiCopied ? <Check size={13} /> : <Copy size={13} />}
                  {upiCopied ? 'Copied' : 'Copy'}
                </button>
                {upiUrl && (
                  <button
                    type="button"
                    onClick={() => setShowUpiQr((v) => !v)}
                    className="btn-ghost min-h-8 rounded-full px-2.5 text-xs"
                  >
                    <QrCode size={13} aria-hidden="true" />
                    {showUpiQr ? 'Hide QR' : 'QR'}
                  </button>
                )}
              </div>
            </div>

            {canLaunchUpi && upiUrl && (
              <button
                type="button"
                onClick={() => void handleOpenUpiApp()}
                className="btn-secondary mt-3 w-full text-xs"
              >
                <ExternalLink size={14} aria-hidden="true" />
                Open UPI app for {formatINR(paiseToPay)}
              </button>
            )}

            {upiNotice && (
              <p className="text-secondary mt-2 text-xs leading-relaxed" role="status">
                {upiNotice}
              </p>
            )}

            {showUpiQr && upiUrl && (
              <div className="mt-3 flex flex-col items-center rounded-xl bg-white p-3">
                <Suspense fallback={<div className="h-[160px] w-[160px]" />}>
                  <QRCode value={upiUrl} size={160} />
                </Suspense>
                <p className="mt-2 text-[11px] text-zinc-600">
                  Scan in GPay, PhonePe, or Paytm, then tap confirm below.
                </p>
              </div>
            )}
          </div>
        )}

        {error && <ErrorMessage message={error} />}

        <div className="flex gap-2.5 pt-1">
          <button type="button" onClick={onClose} className="btn-secondary flex-1">
            Cancel
          </button>
          <button
            type="button"
            onClick={onSubmit}
            disabled={settling}
            className="btn-primary flex-1"
          >
            {settling ? <Spinner size={18} /> : userOwes ? 'Confirm paid' : 'Confirm received'}
          </button>
        </div>
      </div>
    </SheetDialog>
  );
}
