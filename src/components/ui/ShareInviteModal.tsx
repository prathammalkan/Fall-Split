import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  X,
  Copy,
  Share2,
  Check,
  AlertCircle,
  QrCode,
  Camera,
  RefreshCw,
  MessageCircle,
} from 'lucide-react';
import QRCode from 'react-qr-code';
import { useAuth } from '../../context/AuthContext';
import { db } from '../../lib/supabase';
import { consumeRateLimit, formatRateLimitMessage, RATE_LIMITS } from '../../lib/rateLimiter';
import { useDialogAccessibility } from '../../hooks/useDialogAccessibility';
import { Spinner } from './Spinner';
import { getInviteUrl } from '../../lib/inviteUrl';
import { copyTextToClipboard } from '../../lib/clipboard';
import { getConfiguredInviteOrigin, getPublicAppOrigin, shareLinkOrText } from '../../lib/platform';
import { buildWhatsAppUrl } from '../../lib/contacts';

const InviteQrScanner = lazy(() =>
  import('./InviteQrScanner').then((m) => ({ default: m.InviteQrScanner }))
);

interface ShareInviteModalProps {
  onClose: () => void;
  type?: 'friend' | 'group';
  groupId?: string;
  targetGuestId?: string;
  targetGuestName?: string;
  targetGuestHint?: string | null;
  initialTab?: 'qr' | 'scan';
  onScanToken?: (token: string) => void;
}

export function ShareInviteModal({
  onClose,
  type = 'friend',
  groupId,
  targetGuestId,
  targetGuestName,
  targetGuestHint,
  initialTab = 'qr',
  onScanToken,
}: ShareInviteModalProps) {
  const { user, emailVerified } = useAuth();
  const [activeTab, setActiveTab] = useState<'qr' | 'scan'>(
    type === 'friend' && onScanToken ? initialTab : 'qr'
  );
  const [inviteUrl, setInviteUrl] = useState<string | null>(null);
  const [generating, setGenerating] = useState(false);
  const [copied, setCopied] = useState(false);
  const [genError, setGenError] = useState<string | null>(null);
  const [copyFallback, setCopyFallback] = useState(false);
  const dialogRef = useRef<HTMLDivElement>(null);
  const autoLoadedRef = useRef(false);

  useDialogAccessibility(true, onClose, dialogRef);

  const buildUrlForToken = useCallback((token: string): string => {
    return getInviteUrl(
      token,
      getConfiguredInviteOrigin(),
      getPublicAppOrigin(),
      import.meta.env.PROD
    );
  }, []);

  const generateLink = useCallback(
    async (forceNew = false) => {
      if (!user) return;
      if (forceNew) {
        const limitResult = consumeRateLimit('inviteGenerate', RATE_LIMITS.inviteGenerate, user.id);
        if (!limitResult.allowed) {
          setGenError(formatRateLimitMessage('invite generations', limitResult.retryAfterSeconds));
          return;
        }
      }
      setGenerating(true);
      setGenError(null);

      try {
        if (typeof db?.rpc === 'function') {
          const { data: token, error: rpcErr } = await db.rpc('get_or_create_invite_token', {
            p_type: type,
            p_target_id: groupId ?? null,
            p_target_guest_id: targetGuestId ?? null,
            p_force_new: forceNew,
          });
          if (!rpcErr && typeof token === 'string' && token.length >= 16) {
            setInviteUrl(buildUrlForToken(token));
            return;
          }
          if (rpcErr && forceNew) {
            setGenError('Could not generate invite link. Please try again.');
            return;
          }
        }

        // Direct fallback (also preserves legacy test mocks without rpc)
        if (!forceNew) {
          const limitResult = consumeRateLimit(
            'inviteGenerate',
            RATE_LIMITS.inviteGenerate,
            user.id
          );
          if (!limitResult.allowed) {
            setGenError(formatRateLimitMessage('invite generations', limitResult.retryAfterSeconds));
            return;
          }
        }

        const bytes = new Uint8Array(32);
        crypto.getRandomValues(bytes);
        const token = Array.from(bytes)
          .map((b) => b.toString(16).padStart(2, '0'))
          .join('');
        const invitationUrl = buildUrlForToken(token);
        const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();
        const { error } = await db.from('invitation_tokens').insert({
          token,
          type,
          creator_id: user.id,
          target_id: groupId ?? null,
          max_uses: 20,
          expires_at: expiresAt,
        });
        if (error) {
          setGenError('Could not generate invite link. Please try again.');
          return;
        }
        setInviteUrl(invitationUrl);
      } catch (error) {
        setGenError(error instanceof Error ? error.message : 'Configure VITE_APP_URL first.');
      } finally {
        setGenerating(false);
      }
    },
    [buildUrlForToken, groupId, targetGuestId, type, user]
  );

  // Instant 0-click auto-load when persistent RPC is available
  useEffect(() => {
    if (autoLoadedRef.current) return;
    if (!user || !emailVerified || typeof db?.rpc !== 'function') return;
    if (activeTab !== 'qr') return;
    autoLoadedRef.current = true;
    void generateLink(false);
  }, [activeTab, emailVerified, generateLink, user]);

  const copyLink = async () => {
    if (!inviteUrl) return;
    const ok = await copyTextToClipboard(inviteUrl);
    if (ok) {
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
      return;
    }
    const input = document.querySelector<HTMLInputElement>(
      '[role="dialog"] input[aria-label="Invite link"]'
    );
    input?.focus();
    input?.select();
    setCopyFallback(true);
    setTimeout(() => setCopyFallback(false), 4000);
  };

  const shareText = targetGuestName
    ? `Hey ${targetGuestName}, join me on Fall Split to view & settle our shared expenses:`
    : 'Use this link to connect with me on Fall Split!';

  const shareLink = async () => {
    if (!inviteUrl) return;
    const result = await shareLinkOrText({
      title: targetGuestName ? `Fall Split invite for ${targetGuestName}` : 'Fall Split — Join me',
      text: shareText,
      url: inviteUrl,
    });
    if (result === 'unavailable') {
      await copyLink();
    }
  };

  const whatsAppHref = inviteUrl
    ? buildWhatsAppUrl(`${shareText} ${inviteUrl}`, targetGuestHint)
    : null;

  const canSwitchScan = type === 'friend' && Boolean(onScanToken);

  const modal = (
    <div
      ref={dialogRef}
      tabIndex={-1}
      className="fixed inset-0 z-[60] flex items-end justify-center px-4 pb-[max(1.25rem,env(safe-area-inset-bottom))] sm:items-center sm:pb-0"
      role="dialog"
      aria-modal="true"
      aria-label={
        targetGuestName
          ? `Invite ${targetGuestName}`
          : type === 'group'
            ? 'Invite to group'
            : 'Invite friend'
      }
    >
      <div
        className="absolute inset-0 bg-black/65 backdrop-blur-[6px]"
        onClick={onClose}
        aria-hidden="true"
      />
      <div className="sheet-dialog-surface relative z-10 max-h-[88dvh] w-full max-w-sm overflow-y-auto rounded-t-[28px] border border-[var(--surface-glass-border)] bg-[rgb(var(--color-bg-secondary))] p-5 shadow-2xl sm:rounded-3xl">
        <div className="mb-3 flex justify-center sm:hidden" aria-hidden="true">
          <span className="h-1 w-9 rounded-full bg-[rgb(var(--color-text-muted)/0.3)]" />
        </div>
        <div className="mb-4 flex items-center justify-between">
          <h2 className="text-primary text-base font-semibold">
            {targetGuestName
              ? `Invite ${targetGuestName}`
              : type === 'group'
                ? 'Invite to group'
                : 'Connect on Fall Split'}
          </h2>
          <button onClick={onClose} className="btn-ghost p-1" aria-label="Close">
            <X size={20} />
          </button>
        </div>

        {canSwitchScan && (
          <div
            className="segmented mb-4 grid-cols-2"
            role="tablist"
            aria-label="Invite QR or scan mode"
          >
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'qr'}
              onClick={() => setActiveTab('qr')}
              className={`segmented-item flex items-center justify-center gap-1.5 ${
                activeTab === 'qr' ? 'segmented-item-active' : 'text-secondary'
              }`}
            >
              <QrCode size={14} aria-hidden="true" />
              <span>My QR</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'scan'}
              onClick={() => setActiveTab('scan')}
              className={`segmented-item flex items-center justify-center gap-1.5 ${
                activeTab === 'scan' ? 'segmented-item-active' : 'text-secondary'
              }`}
            >
              <Camera size={14} aria-hidden="true" />
              <span>Scan QR</span>
            </button>
          </div>
        )}

        {activeTab === 'scan' && onScanToken ? (
          <Suspense
            fallback={
              <div className="flex justify-center py-10">
                <Spinner size={28} />
              </div>
            }
          >
            <InviteQrScanner
              embedded
              onScan={(token) => onScanToken(token)}
              onClose={() => setActiveTab('qr')}
            />
          </Suspense>
        ) : (
          <>
            {genError && (
              <div className="mb-4 flex items-center gap-2 rounded-lg border border-[rgb(var(--color-negative)/0.3)] bg-[rgb(var(--color-negative)/0.1)] p-3">
                <AlertCircle size={16} className="flex-shrink-0 text-[rgb(var(--color-negative))]" />
                <p className="text-sm text-[rgb(var(--color-negative))]">{genError}</p>
              </div>
            )}

            {!inviteUrl ? (
              <div className="text-center">
                <div className="mx-auto mb-4 flex h-14 w-14 items-center justify-center rounded-2xl bg-[rgb(var(--color-accent)/0.1)]">
                  {generating ? (
                    <Spinner size={26} />
                  ) : (
                    <QrCode size={28} className="text-[rgb(var(--color-accent))]" />
                  )}
                </div>
                <p className="text-secondary mb-2 text-sm font-medium">
                  {targetGuestName
                    ? `Send ${targetGuestName} their claim link`
                    : type === 'group'
                      ? 'Invite someone to this group'
                      : 'Connect with a friend'}
                </p>
                <p className="text-muted mb-4 text-xs">
                  {targetGuestName
                    ? 'When they join with this link, shared expenses move straight into their real ledger.'
                    : 'Share a secure link or let them scan your QR code — no pending requests needed.'}
                </p>
                {!emailVerified && (
                  <div className="mb-4 rounded-lg border border-[rgb(var(--color-pending)/0.35)] bg-[rgb(var(--color-pending)/0.08)] p-3 text-left">
                    <p className="text-xs font-medium text-[rgb(var(--color-pending))]">
                      Verify your email before sending invites.
                    </p>
                  </div>
                )}
                <button
                  onClick={() => void generateLink(false)}
                  className="btn-primary w-full"
                  disabled={generating || !emailVerified}
                  title={!emailVerified ? 'Verify your email to generate invite links' : undefined}
                >
                  {generating ? <Spinner size={18} /> : <Share2 size={18} />}
                  Generate invite link
                </button>
              </div>
            ) : (
              <div className="space-y-4">
                <div className="flex flex-col items-center gap-2">
                  <div className="flex justify-center rounded-2xl bg-white p-4 shadow-sm">
                    <QRCode value={inviteUrl} size={172} />
                  </div>
                  <p className="sr-only" role="status">
                    QR code encodes the invitation link shown below.
                  </p>
                  <p className="text-muted flex items-center gap-1.5 text-xs">
                    <QrCode size={13} aria-hidden="true" />
                    {targetGuestName
                      ? `${targetGuestName} can scan or open to claim splits`
                      : 'Instant 1-tap connection — expires in 7 days'}
                  </p>
                </div>

                {copied && (
                  <p className="text-center text-sm text-[rgb(var(--color-positive))]" role="status">
                    Link copied.
                  </p>
                )}
                {copyFallback && (
                  <p className="text-center text-sm text-[rgb(var(--color-pending))]" role="status">
                    Clipboard unavailable. The link is selected; copy it manually.
                  </p>
                )}

                <div className="flex gap-2">
                  <input
                    readOnly
                    value={inviteUrl}
                    className="input flex-1 truncate font-mono text-xs"
                    onClick={(e) => (e.target as HTMLInputElement).select()}
                    aria-label="Invite link"
                  />
                  <button
                    onClick={() => void copyLink()}
                    className="btn-secondary flex-shrink-0 px-3"
                    aria-label={copied ? 'Copied!' : 'Copy link'}
                  >
                    {copied ? (
                      <Check size={16} className="text-[rgb(var(--color-positive))]" />
                    ) : (
                      <Copy size={16} />
                    )}
                  </button>
                </div>

                <div className="grid grid-cols-2 gap-2">
                  {whatsAppHref && (
                    <a
                      href={whatsAppHref}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="btn-secondary flex items-center justify-center gap-1.5 text-xs"
                    >
                      <MessageCircle size={15} className="text-[rgb(var(--color-positive))]" />
                      WhatsApp
                    </a>
                  )}
                  <button
                    onClick={() => void shareLink()}
                    className={`btn-primary text-xs ${whatsAppHref ? '' : 'col-span-2'}`}
                  >
                    <Share2 size={15} /> Share link
                  </button>
                </div>

                <div className="flex items-center justify-between px-1 text-[11px]">
                  <span className="text-muted">Private link · Valid 7 days</span>
                  <button
                    type="button"
                    disabled={generating}
                    onClick={() => void generateLink(true)}
                    className="text-accent-label inline-flex items-center gap-1 font-medium hover:underline"
                  >
                    <RefreshCw size={11} className={generating ? 'animate-spin' : ''} />
                    Reset link
                  </button>
                </div>
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );

  return typeof document !== 'undefined' ? createPortal(modal, document.body) : modal;
}
