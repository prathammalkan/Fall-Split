import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useParams, useNavigate } from 'react-router-dom';
import { useAuth } from '../../context/AuthContext';
import { db } from '../../lib/supabase';
import { invalidateLedgerCaches } from '../../lib/pageCache';
import { toSafeErrorMessage } from '../../lib/errorMessages';
import { LoadingScreen } from '../../components/ui/LoadingScreen';
import { ErrorMessage } from '../../components/ui/ErrorMessage';
import { CheckCircle2 } from 'lucide-react';
import { Logo } from '../../components/brand/Logo';
import { Spinner } from '../../components/ui/Spinner';
import { formatINR } from '../../lib/formatINR';

export function InvitePage() {
  const { token } = useParams<{ token: string }>();
  const { user } = useAuth();
  const navigate = useNavigate();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [creatorName, setCreatorName] = useState<string>('Someone');
  const [inviteType, setInviteType] = useState<string>('friend');
  const [guestClaimInfo, setGuestClaimInfo] = useState<{
    name: string;
    count: number;
    netPaise: number;
  } | null>(null);
  const [promotedCount, setPromotedCount] = useState<number>(0);
  const [accepting, setAccepting] = useState(false);
  const [success, setSuccess] = useState(false);
  const redirectTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (redirectTimerRef.current !== null) {
        clearTimeout(redirectTimerRef.current);
      }
    };
  }, []);

  const loadInvite = useCallback(async () => {
    setLoading(true);
    setError(null);
    if (!token || !/^[a-zA-Z0-9_-]{16,128}$/.test(token)) {
      setError('Invalid invitation link.');
      setLoading(false);
      return;
    }
    try {
      const previewResult = (await db.rpc('get_invitation_preview', { p_token: token })) as {
        data: {
          type?: string;
          creator_name?: string;
          guest_name?: string | null;
          guest_expense_count?: number;
          guest_net_paise?: number;
        } | null;
        error: { message: string } | null;
      };
      const { data, error: previewError } = previewResult;
      if (previewError) throw previewError;
      const preview = data;
      if (!preview || !preview.type) {
        setError('This invitation is invalid, expired, revoked, or has reached its use limit.');
        return;
      }
      setCreatorName(preview.creator_name ?? 'Someone');
      setInviteType(preview.type);
      if (preview.guest_name && (preview.guest_expense_count ?? 0) > 0) {
        setGuestClaimInfo({
          name: preview.guest_name,
          count: preview.guest_expense_count ?? 0,
          netPaise: preview.guest_net_paise ?? 0,
        });
      } else {
        setGuestClaimInfo(null);
      }
    } catch (err) {
      setError(toSafeErrorMessage(err, 'Could not check this invitation. Please try again.'));
    } finally {
      setLoading(false);
    }
  }, [token]);

  useEffect(() => {
    void Promise.resolve().then(() => loadInvite());
  }, [loadInvite]);

  const acceptInvite = async () => {
    if (!user || !token) return;
    setAccepting(true);
    setError(null);
    try {
      const rpcResult = (await db.rpc('accept_invitation', { p_token: token })) as {
        data: {
          success?: boolean;
          error?: string;
          type?: string;
          groupId?: string;
          promotedCount?: number;
        } | null;
        error: { message: string } | null;
      };
      const { data, error: rpcErr } = rpcResult;
      if (rpcErr) {
        setError(toSafeErrorMessage(rpcErr, 'Failed to accept invitation.'));
        return;
      }
      const result = data;
      if (result?.error) {
        setError(result.error);
        return;
      }
      invalidateLedgerCaches(user.id);
      setPromotedCount(result?.promotedCount ?? 0);
      setSuccess(true);
      // Navigate to appropriate page after short delay
      if (redirectTimerRef.current !== null) {
        clearTimeout(redirectTimerRef.current);
      }
      redirectTimerRef.current = setTimeout(() => {
        if (result?.type === 'group' && result.groupId) {
          navigate(`/groups/${result.groupId}`, { replace: true });
        } else {
          navigate('/friends', { replace: true });
        }
      }, 1500);
    } catch (err) {
      setError(toSafeErrorMessage(err, 'Failed to accept invitation. Please try again.'));
    } finally {
      setAccepting(false);
    }
  };

  if (loading) return <LoadingScreen />;

  return (
    <div className="flex min-h-[100dvh] items-center justify-center px-4 py-6">
      <div className="w-full max-w-sm text-center">
        <div className="card-elevated rounded-3xl p-6">
          <Logo size={44} className="mx-auto mb-5" />
          {success ? (
            <>
              <div className="mx-auto mb-4 flex h-14 w-14 items-center justify-center rounded-full bg-[rgb(var(--color-positive)/0.14)] text-[rgb(var(--color-positive))]">
                <CheckCircle2 size={28} aria-hidden="true" />
              </div>
              <h1 className="text-primary mb-2 text-xl font-bold">You're connected!</h1>
              <p className="text-secondary text-sm">
                {promotedCount > 0
                  ? `Connected and synced ${promotedCount} shared ${promotedCount === 1 ? 'expense' : 'expenses'} to your ledger!`
                  : 'Redirecting you now…'}
              </p>
            </>
          ) : error ? (
            <>
              <ErrorMessage message={error} />
              <button onClick={() => navigate('/')} className="btn-secondary mt-4 w-full">
                Go home
              </button>
            </>
          ) : (
            <>
              <h1 className="text-primary mb-2 text-xl font-bold">You're invited!</h1>
              <p className="text-secondary mb-2 text-sm">
                <strong className="text-primary">{creatorName}</strong> invited you to connect on Fall Split.
              </p>
              <p className="text-muted mb-6 text-xs">
                {inviteType === 'group'
                  ? 'Accept to join their group.'
                  : 'Accept to become friends and split expenses together.'}
              </p>
              {guestClaimInfo && (
                <div className="mb-5 rounded-2xl border border-[rgb(var(--color-accent)/0.28)] bg-[rgb(var(--color-accent)/0.08)] p-3 text-xs">
                  <p className="text-primary font-semibold">
                    {guestClaimInfo.count}{' '}
                    {guestClaimInfo.count === 1 ? 'shared expense' : 'shared expenses'} ready for{' '}
                    {guestClaimInfo.name}
                  </p>
                  {guestClaimInfo.netPaise !== 0 && (
                    <p className="text-muted mt-0.5 tabular-nums">
                      {guestClaimInfo.netPaise > 0
                        ? `You owe ${formatINR(guestClaimInfo.netPaise)}`
                        : `Owed to you ${formatINR(Math.abs(guestClaimInfo.netPaise))}`}
                    </p>
                  )}
                </div>
              )}
              {!user ? (
                <>
                  <Link
                    to={`/login?redirect=${encodeURIComponent(`/invite/${token}`)}`}
                    className="btn-primary w-full"
                  >
                    Sign in to accept
                  </Link>
                  <Link
                    to={`/register?redirect=${encodeURIComponent(`/invite/${token}`)}`}
                    className="btn-secondary mt-2.5 w-full"
                  >
                    Create an account
                  </Link>
                </>
              ) : (
                <button
                  onClick={() => void acceptInvite()}
                  className="btn-primary w-full"
                  disabled={accepting}
                >
                  {accepting ? <Spinner size={18} /> : null}
                  Accept invitation
                </button>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}
