import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react';
import { Camera, Check, Copy, Link2, QrCode, RefreshCw, Share2 } from 'lucide-react';
import { useAuth } from '../auth/AuthContext';
import { SheetDialog } from '../../components/ui/SheetDialog';
import { ErrorMessage } from '../../components/ui/ErrorMessage';
import { Spinner } from '../../components/ui/Spinner';
import { db } from '../../lib/supabase';
import { copyTextToClipboard } from '../../lib/clipboard';
import { toSafeErrorMessage } from '../../lib/errorMessages';
import { getInviteUrl } from '../../lib/inviteUrl';
import { formatRateLimitMessage, consumeRateLimit, RATE_LIMITS } from '../../lib/rateLimiter';
import { getConfiguredInviteOrigin, getPublicAppOrigin, shareLinkOrText } from '../../lib/platform';
import { InviteQrScanner } from './InviteQrScanner';

const QRCode = lazy(() => import('react-qr-code'));

export interface ShareInviteModalProps {
  type: 'friend' | 'group';
  groupId?: string;
  onClose: () => void;
  initialTab?: 'qr' | 'scan';
  onScanToken?: (token: string) => void;
}

/**
 * Generates a personal or group invite link + QR code, and optionally switches to QR scanning.
 */
export function ShareInviteModal({
  type,
  groupId,
  onClose,
  initialTab = 'qr',
  onScanToken,
}: ShareInviteModalProps) {
  const { user, emailVerified } = useAuth();
  const [activeTab, setActiveTab] = useState<'qr' | 'scan'>(
    type === 'friend' && initialTab === 'scan' && onScanToken ? 'scan' : 'qr'
  );
  const [inviteUrl, setInviteUrl] = useState<string | null>(null);
  const [generating, setGenerating] = useState(false);
  const [genError, setGenError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [copyFallback, setCopyFallback] = useState(false);
  const autoLoadedRef = useRef(false);

  const buildUrlForToken = useCallback(
    (token: string) =>
      getInviteUrl(token, getConfiguredInviteOrigin(), getPublicAppOrigin(), import.meta.env.PROD),
    []
  );

  const generateLink = useCallback(
    async (forceNew = false) => {
      if (!user) return;

      if (forceNew) {
        const limitResult = consumeRateLimit('inviteGenerate', RATE_LIMITS.inviteGenerate, user.id);
        if (!limitResult.allowed) {
          setGenError(formatRateLimitMessage('invite refreshes', limitResult.retryAfterSeconds));
          return;
        }
      }

      setGenerating(true);
      setGenError(null);
      try {
        if (typeof db?.rpc === 'function') {
          const { data: token, error } = await db.rpc('get_or_create_invite_token', {
            p_type: type,
            p_target_id: groupId ?? null,
            p_force_new: forceNew,
          });
          if (!error && typeof token === 'string' && token.length > 0) {
            setInviteUrl(buildUrlForToken(token));
            return;
          }
          if (error) {
            setGenError(
              toSafeErrorMessage(error, 'Could not generate invite link. Please try again.')
            );
            return;
          }
        }

        // Direct fallback for mock clients without db.rpc
        const bytes = new Uint8Array(24);
        crypto.getRandomValues(bytes);
        const token = Array.from(bytes)
          .map((b) => b.toString(16).padStart(2, '0'))
          .join('');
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
        setInviteUrl(buildUrlForToken(token));
      } catch (err) {
        setGenError(err instanceof Error ? err.message : 'Could not prepare invite URL.');
      } finally {
        setGenerating(false);
      }
    },
    [buildUrlForToken, groupId, type, user]
  );

  useEffect(() => {
    if (autoLoadedRef.current) return;
    if (!user || !emailVerified || activeTab !== 'qr') return;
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
    setCopyFallback(true);
    setTimeout(() => setCopyFallback(false), 3500);
  };

  const shareLink = async () => {
    if (!inviteUrl) return;
    const result = await shareLinkOrText({
      title: type === 'group' ? 'Join my Fall Split group' : 'Connect on Fall Split',
      text: 'Use this link to connect on Fall Split:',
      url: inviteUrl,
    });
    if (result === 'unavailable') {
      await copyLink();
    }
  };

  const canSwitchScan = type === 'friend' && Boolean(onScanToken);

  return (
    <SheetDialog
      onClose={onClose}
      title={type === 'group' ? 'Invite to group' : 'Connect on Fall Split'}
    >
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
        <InviteQrScanner
          embedded
          onScan={(token) => {
            onScanToken(token);
            onClose();
          }}
          onClose={onClose}
        />
      ) : !emailVerified ? (
        <div className="rounded-2xl border border-[rgb(var(--color-pending)/0.3)] bg-[rgb(var(--color-pending)/0.08)] p-4 text-center">
          <p className="text-primary text-sm font-semibold">Verify your email first</p>
          <p className="text-secondary mt-1 text-xs leading-relaxed">
            Confirm your email address in your inbox before creating invite links.
          </p>
        </div>
      ) : !inviteUrl ? (
        <div className="space-y-4">
          {generating ? (
            <div className="flex flex-col items-center py-8">
              <Spinner size={28} />
              <p className="text-muted mt-3 text-xs">Preparing your invite link…</p>
            </div>
          ) : (
            <>
              <div className="rounded-2xl border border-[rgb(var(--color-border))] bg-[rgb(var(--color-bg-tertiary)/0.45)] p-5 text-center">
                <Link2 size={24} className="text-muted mx-auto mb-2" aria-hidden="true" />
                <p className="text-secondary text-sm">
                  Create a single shareable link &amp; QR code valid for 7 days.
                </p>
              </div>
              {genError && <ErrorMessage message={genError} />}
              <button
                type="button"
                onClick={() => void generateLink(false)}
                className="btn-primary w-full"
              >
                Create invite link
              </button>
            </>
          )}
        </div>
      ) : (
        <div className="space-y-4 text-center">
          <div className="inline-flex rounded-2xl bg-white p-4 shadow-sm ring-1 ring-black/5">
            <Suspense fallback={<div className="h-[192px] w-[192px]" />}>
              <QRCode value={inviteUrl} size={192} />
            </Suspense>
          </div>
          <p className="text-secondary text-xs">
            Ask your friend to scan this QR code or open the link below.
          </p>

          <input
            type="text"
            readOnly
            value={inviteUrl}
            aria-label="Invite link"
            onFocus={(event) => event.currentTarget.select()}
            className="input bg-[rgb(var(--color-bg-tertiary)/0.45)] text-center text-xs"
          />

          {genError && <ErrorMessage message={genError} />}
          {copyFallback && (
            <p className="text-secondary text-xs" role="status">
              Select the link above and copy it manually.
            </p>
          )}

          <div className="grid grid-cols-2 gap-2.5">
            <button type="button" onClick={() => void copyLink()} className="btn-secondary">
              {copied ? (
                <Check size={15} aria-hidden="true" />
              ) : (
                <Copy size={15} aria-hidden="true" />
              )}
              {copied ? 'Copied!' : 'Copy link'}
            </button>
            <button type="button" onClick={() => void shareLink()} className="btn-primary">
              <Share2 size={15} aria-hidden="true" /> Share
            </button>
          </div>

          <button
            type="button"
            onClick={() => void generateLink(true)}
            disabled={generating}
            className="btn-ghost text-muted mx-auto min-h-9 px-3 text-xs"
          >
            <RefreshCw size={12} className={generating ? 'animate-spin' : ''} aria-hidden="true" />
            Refresh QR code
          </button>
        </div>
      )}
    </SheetDialog>
  );
}
