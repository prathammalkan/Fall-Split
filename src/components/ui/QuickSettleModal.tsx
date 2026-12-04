import { lazy, Suspense, useEffect, useMemo, useState } from 'react';
import { Check, Copy, ExternalLink, Handshake, QrCode, X } from 'lucide-react';
import { useAuth } from '../../context/AuthContext';
import { db } from '../../lib/supabase';
import { formatINR, parseINR } from '../../lib/formatINR';
import { buildSafeUpiUrl, isValidUpiId, toSafeErrorMessage } from '../../lib/errorMessages';
import { consumeRateLimit, formatRateLimitMessage, RATE_LIMITS } from '../../lib/rateLimiter';
import { invalidateLedgerCaches } from '../../lib/pageCache';
import { copyTextToClipboard } from '../../lib/clipboard';
import { SheetDialog } from './SheetDialog';
import { Avatar } from './Avatar';
import { Spinner } from './Spinner';
import { ErrorMessage } from './ErrorMessage';
import type { Profile } from '../../types';

const QRCode = lazy(() => import('react-qr-code'));

export interface QuickSettleCandidate {
  userId: string;
  displayName: string;
  username?: string;
  avatarUrl?: string | null;
  amountOwedPaise: number; // positive integer representing how much user owes candidate
}

export interface QuickSettleModalProps {
  onClose: () => void;
  candidates: QuickSettleCandidate[];
  initialFriendId?: string;
  groupId?: string;
  onSettled?: () => void;
}

export function QuickSettleModal({
  onClose,
  candidates,
  initialFriendId,
  groupId,
  onSettled,
}: QuickSettleModalProps) {
  const { user, emailVerified } = useAuth();
  const [selectedId, setSelectedId] = useState<string>(() => {
    if (initialFriendId && candidates.some((c) => c.userId === initialFriendId)) {
      return initialFriendId;
    }
    return candidates[0]?.userId ?? '';
  });

  const activeCandidate = useMemo(
    () => candidates.find((c) => c.userId === selectedId) ?? candidates[0] ?? null,
    [candidates, selectedId]
  );

  const [amountStr, setAmountStr] = useState(() =>
    activeCandidate ? (activeCandidate.amountOwedPaise / 100).toFixed(2) : ''
  );
  const [recipientUpi, setRecipientUpi] = useState<string | null>(null);
  const [loadingUpi, setLoadingUpi] = useState(false);
  const [showQr, setShowQr] = useState(false);
  const [copiedUpi, setCopiedUpi] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [idempotencyKey, setIdempotencyKey] = useState(() =>
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? `qset-${Date.now()}-${crypto.randomUUID()}`
      : `qset-${Date.now()}`
  );

  useEffect(() => {
    if (!activeCandidate) return;
    setAmountStr((activeCandidate.amountOwedPaise / 100).toFixed(2));
    setError(null);
    setShowQr(false);
    setRecipientUpi(null);
    setIdempotencyKey(
      typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? `qset-${Date.now()}-${crypto.randomUUID()}`
        : `qset-${Date.now()}`
    );

    if (typeof db?.rpc !== 'function') return;
    let cancelled = false;
    setLoadingUpi(true);
    void (async () => {
      try {
        const { data } = await db.rpc('get_profile_for_user', {
          p_user_id: activeCandidate.userId,
        });
        const prof = Array.isArray(data) ? (data[0] as Profile | undefined) : undefined;
        if (!cancelled) {
          const upi = prof?.upi_id?.trim() ?? null;
          setRecipientUpi(upi && isValidUpiId(upi) ? upi : null);
        }
      } catch {
        if (!cancelled) setRecipientUpi(null);
      } finally {
        if (!cancelled) setLoadingUpi(false);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [activeCandidate]);

  const parsedPaise = parseINR(amountStr);
  const upiUrl = useMemo(() => {
    if (!recipientUpi || !activeCandidate) return null;
    const payPaise = parsedPaise && parsedPaise > 0 ? parsedPaise : activeCandidate.amountOwedPaise;
    return buildSafeUpiUrl(recipientUpi, payPaise, activeCandidate.displayName);
  }, [recipientUpi, activeCandidate, parsedPaise]);

  const handleCopyUpi = async () => {
    if (!recipientUpi) return;
    const copied = await copyTextToClipboard(recipientUpi);
    setCopiedUpi(copied);
    if (copied) {
      window.setTimeout(() => setCopiedUpi(false), 1800);
    }
  };

  const handleSettle = async () => {
    if (!user?.id || !activeCandidate || submitting) return;
    setError(null);

    if (!emailVerified) {
      setError('Verify your email to record settlements.');
      return;
    }

    if (!parsedPaise || parsedPaise <= 0) {
      setError('Enter a valid amount greater than zero.');
      return;
    }

    if (parsedPaise > activeCandidate.amountOwedPaise) {
      setError(
        `Amount cannot exceed what you owe (${formatINR(activeCandidate.amountOwedPaise)}).`
      );
      return;
    }

    const limitResult = consumeRateLimit(
      'settlementPropose',
      RATE_LIMITS.settlementPropose,
      user.id
    );
    if (!limitResult.allowed) {
      setError(formatRateLimitMessage('settlement requests', limitResult.retryAfterSeconds));
      return;
    }

    setSubmitting(true);
    try {
      const { error: rpcErr } = await db.rpc('propose_settlement', {
        p_recipient_id: activeCandidate.userId,
        p_amount_paise: parsedPaise,
        p_idempotency_key: idempotencyKey,
        ...(groupId ? { p_group_id: groupId } : {}),
      });
      if (rpcErr) {
        setError(toSafeErrorMessage(rpcErr, 'Could not record settlement. Please try again.'));
        return;
      }

      invalidateLedgerCaches(user.id);
      window.dispatchEvent(new CustomEvent('fs:ledger-updated'));
      onSettled?.();
      onClose();
    } catch (err) {
      setError(toSafeErrorMessage(err, 'Could not record settlement. Please try again.'));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <SheetDialog title="Quick settle up" onClose={() => !submitting && onClose()}>
      <div className="space-y-4 p-5">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <span className="flex h-8 w-8 items-center justify-center rounded-xl bg-[rgb(var(--color-positive)/0.16)] text-[rgb(var(--color-positive))]">
              <Handshake size={16} aria-hidden="true" />
            </span>
            <div>
              <h2 className="text-primary text-base font-bold">Quick Settle Up</h2>
              <p className="text-muted text-[11px]">Pay via UPI &amp; notify recipient instantly</p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={submitting}
            className="btn-ghost min-h-9 rounded-full p-1.5"
            aria-label="Close settle up"
          >
            <X size={18} aria-hidden="true" />
          </button>
        </div>

        {!activeCandidate ? (
          <div className="rounded-2xl border border-[var(--surface-glass-border)] bg-[var(--surface-control)] p-4 text-center">
            <p className="text-primary text-sm font-semibold">Nothing left to pay</p>
            <p className="text-muted mt-1 text-xs">You have no outstanding debts right now.</p>
          </div>
        ) : (
          <>
            {candidates.length > 1 && (
              <div className="no-scrollbar flex gap-2 overflow-x-auto pb-1">
                {candidates.map((c) => {
                  const selected = c.userId === activeCandidate.userId;
                  return (
                    <button
                      key={c.userId}
                      type="button"
                      onClick={() => setSelectedId(c.userId)}
                      className={`flex flex-shrink-0 items-center gap-2 rounded-2xl border px-3 py-1.5 text-xs font-semibold transition-all ${
                        selected
                          ? 'border-[rgb(var(--color-accent-bright))] bg-[rgb(var(--color-accent-bright)/0.2)] text-[rgb(var(--color-accent-text))]'
                          : 'text-secondary border-[var(--surface-glass-border)] bg-[var(--surface-control)]'
                      }`}
                    >
                      <Avatar src={c.avatarUrl ?? null} name={c.displayName} size={24} />
                      <span>{c.displayName.split(' ')[0]}</span>
                      <span className="tabular-nums opacity-80">
                        {formatINR(c.amountOwedPaise)}
                      </span>
                    </button>
                  );
                })}
              </div>
            )}

            <div className="flex items-center gap-3 rounded-2xl border border-[var(--surface-glass-border)] bg-[var(--surface-control)] p-3.5">
              <Avatar
                src={activeCandidate.avatarUrl ?? null}
                name={activeCandidate.displayName}
                size={40}
              />
              <div className="min-w-0 flex-1">
                <p className="text-primary truncate text-sm font-semibold">
                  Paying {activeCandidate.displayName}
                </p>
                <p className="text-muted text-xs tabular-nums">
                  Total due: {formatINR(activeCandidate.amountOwedPaise)}
                </p>
              </div>
            </div>

            <div>
              <label
                htmlFor="quick-settle-amount"
                className="text-secondary mb-1 block text-xs font-medium"
              >
                Settlement amount (INR)
              </label>
              <div className="relative">
                <span className="text-muted absolute top-1/2 left-3.5 -translate-y-1/2 font-semibold">
                  ₹
                </span>
                <input
                  id="quick-settle-amount"
                  type="text"
                  inputMode="decimal"
                  value={amountStr}
                  onChange={(e) => setAmountStr(e.target.value)}
                  className="input pl-8 font-semibold tabular-nums"
                  aria-label="Settlement amount in rupees"
                />
              </div>
            </div>

            {loadingUpi ? (
              <div className="flex items-center gap-2 py-1 text-xs">
                <Spinner size={14} />
                <span className="text-muted">Checking UPI details…</span>
              </div>
            ) : recipientUpi && upiUrl ? (
              <div className="space-y-2.5 rounded-2xl border border-[var(--surface-glass-border)] bg-[var(--surface-control)] p-3.5">
                <div className="flex items-center justify-between gap-2">
                  <div className="min-w-0">
                    <p className="text-primary text-xs font-semibold">Instant UPI Payment</p>
                    <p className="text-muted truncate font-mono text-[11px]">{recipientUpi}</p>
                  </div>
                  <div className="flex gap-1.5">
                    <button
                      type="button"
                      onClick={() => void handleCopyUpi()}
                      className="chip cursor-pointer text-[11px]"
                    >
                      {copiedUpi ? (
                        <>
                          <Check size={12} className="text-[rgb(var(--color-positive))]" />
                          Copied
                        </>
                      ) : (
                        <>
                          <Copy size={12} /> Copy
                        </>
                      )}
                    </button>
                    <button
                      type="button"
                      onClick={() => setShowQr((prev) => !prev)}
                      className="chip cursor-pointer text-[11px]"
                    >
                      <QrCode size={12} /> {showQr ? 'Hide QR' : 'QR'}
                    </button>
                  </div>
                </div>

                {showQr && (
                  <div className="flex justify-center pt-1">
                    <div className="rounded-xl bg-white p-3 shadow-xs">
                      <Suspense
                        fallback={
                          <div className="flex h-[156px] w-[156px] items-center justify-center">
                            <Spinner size={22} />
                          </div>
                        }
                      >
                        <QRCode value={upiUrl} size={156} />
                      </Suspense>
                    </div>
                  </div>
                )}

                <a
                  href={upiUrl}
                  rel="noopener noreferrer"
                  className="btn-secondary w-full text-xs font-semibold"
                >
                  <ExternalLink size={14} aria-hidden="true" />
                  Pay via UPI app first
                </a>
              </div>
            ) : null}

            {error && <ErrorMessage message={error} />}

            <div className="flex gap-2">
              <button
                type="button"
                onClick={onClose}
                disabled={submitting}
                className="btn-secondary flex-1"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={() => void handleSettle()}
                disabled={submitting || !parsedPaise || parsedPaise <= 0}
                className="btn-primary flex-[1.5]"
              >
                {submitting ? (
                  <>
                    <Spinner size={16} /> Sending…
                  </>
                ) : (
                  <>
                    <Check size={15} aria-hidden="true" />
                    I&apos;ve Paid {parsedPaise ? formatINR(parsedPaise) : ''}
                  </>
                )}
              </button>
            </div>
          </>
        )}
      </div>
    </SheetDialog>
  );
}
