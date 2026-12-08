import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { CheckCircle2 } from 'lucide-react';
import { useAuth } from '../auth/AuthContext';
import { ROUTES } from '../../app/routes';
import { Logo } from '../../components/brand/Logo';
import { ErrorMessage } from '../../components/ui/ErrorMessage';
import { LoadingScreen } from '../../components/ui/LoadingScreen';
import { Spinner } from '../../components/ui/Spinner';
import { toSafeErrorMessage } from '../../lib/errorMessages';
import { invalidateLedgerCaches } from '../../lib/pageCache';
import { db } from '../../lib/supabase';

interface InvitePreview {
  type?: string;
  creator_name?: string;
}

interface AcceptInviteResult {
  success?: boolean;
  error?: string;
  type?: string;
  groupId?: string;
  friendId?: string;
}

/**
 * Handles /invite/:token preview, sign-in handoff, and invitation acceptance.
 */
export function InvitePage() {
  const { token } = useParams<{ token: string }>();
  const { user, emailVerified } = useAuth();
  const navigate = useNavigate();

  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [creatorName, setCreatorName] = useState('Someone');
  const [inviteType, setInviteType] = useState<'friend' | 'group'>('friend');
  const [accepting, setAccepting] = useState(false);
  const [success, setSuccess] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) clearTimeout(timerRef.current);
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
      const res = (await db.rpc('get_invitation_preview', { p_token: token })) as {
        data: InvitePreview | null;
        error: { message: string } | null;
      };
      if (res.error) throw res.error;
      if (!res.data?.type) {
        setError('This invitation is invalid, expired, revoked, or has reached its use limit.');
        return;
      }
      setCreatorName(res.data.creator_name ?? 'Someone');
      setInviteType(res.data.type === 'group' ? 'group' : 'friend');
    } catch (err) {
      setError(toSafeErrorMessage(err, 'Could not check this invitation. Please try again.'));
    } finally {
      setLoading(false);
    }
  }, [token]);

  useEffect(() => {
    void loadInvite();
  }, [loadInvite]);

  const acceptInvite = async () => {
    if (!user || !token || accepting) return;
    setAccepting(true);
    setError(null);
    try {
      const res = (await db.rpc('accept_invitation', { p_token: token })) as {
        data: AcceptInviteResult | null;
        error: { message: string } | null;
      };
      if (res.error) {
        setError(toSafeErrorMessage(res.error, 'Failed to accept invitation.'));
        return;
      }
      if (res.data?.error) {
        setError(res.data.error);
        return;
      }

      invalidateLedgerCaches(user.id);
      setSuccess(true);

      const destination =
        res.data?.type === 'group' && res.data.groupId
          ? ROUTES.groupDetail(res.data.groupId)
          : res.data?.friendId
            ? ROUTES.friendDetail(res.data.friendId)
            : ROUTES.friends;

      timerRef.current = setTimeout(() => {
        navigate(destination, { replace: true });
      }, 900);
    } catch (err) {
      setError(toSafeErrorMessage(err, 'Failed to accept invitation. Please try again.'));
    } finally {
      setAccepting(false);
    }
  };

  if (loading) return <LoadingScreen />;

  const redirectTarget = encodeURIComponent(token ? ROUTES.invite(token) : ROUTES.home);

  return (
    <div className="safe-screen flex min-h-[100dvh] items-center justify-center px-4 py-8">
      <div className="w-full max-w-sm text-center">
        <div className="card-elevated rounded-3xl p-6">
          <Logo size={44} className="mx-auto mb-5" />

          {success ? (
            <>
              <div className="mx-auto mb-4 flex h-14 w-14 items-center justify-center rounded-full bg-[rgb(var(--color-positive)/0.14)] text-[rgb(var(--color-positive))]">
                <CheckCircle2 size={28} aria-hidden="true" />
              </div>
              <h1 className="text-primary mb-1.5 text-xl font-bold">You&apos;re connected</h1>
              <p className="text-secondary text-sm">Opening your ledger…</p>
            </>
          ) : error ? (
            <>
              <ErrorMessage message={error} />
              <button
                type="button"
                onClick={() => navigate(ROUTES.home, { replace: true })}
                className="btn-secondary mt-4 w-full"
              >
                Go home
              </button>
            </>
          ) : (
            <>
              <h1 className="text-primary mb-2 text-xl font-bold">You&apos;re invited</h1>
              <p className="text-secondary mb-2 text-sm">
                <strong className="text-primary">{creatorName}</strong> invited you on Fall Split.
              </p>
              <p className="text-muted mb-6 text-xs">
                {inviteType === 'group'
                  ? 'Accept to join their shared expense group.'
                  : 'Accept to connect as friends and split expenses.'}
              </p>

              {!user ? (
                <div className="space-y-2.5">
                  <Link
                    to={`${ROUTES.login}?redirect=${redirectTarget}`}
                    className="btn-primary w-full"
                  >
                    Sign in to accept
                  </Link>
                  <Link
                    to={`${ROUTES.register}?redirect=${redirectTarget}`}
                    className="btn-secondary w-full"
                  >
                    Create an account
                  </Link>
                </div>
              ) : !emailVerified ? (
                <div className="space-y-3">
                  <p className="text-secondary text-xs">
                    Verify your email before accepting invitations.
                  </p>
                  <Link to={ROUTES.verifyEmail} className="btn-primary w-full">
                    Verify email
                  </Link>
                </div>
              ) : (
                <button
                  type="button"
                  onClick={() => void acceptInvite()}
                  disabled={accepting}
                  className="btn-primary w-full"
                >
                  {accepting ? <Spinner size={18} /> : 'Accept invitation'}
                </button>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}
