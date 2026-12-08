import { useEffect, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { z } from 'zod';
import { Lock, Eye, EyeOff } from 'lucide-react';
import { useAuth } from './AuthContext';
import { supabase } from '../../lib/supabase';
import { ROUTES } from '../../app/routes';
import { Logo } from '../../components/brand/Logo';
import { ErrorMessage } from '../../components/ui/ErrorMessage';
import { Spinner } from '../../components/ui/Spinner';

const schema = z
  .object({
    password: z
      .string()
      .min(8, 'Password must be at least 8 characters')
      .regex(/[A-Z]/, 'Include at least one uppercase letter')
      .regex(/[0-9]/, 'Include at least one number'),
    confirmPassword: z.string(),
  })
  .refine((d) => d.password === d.confirmPassword, {
    message: 'Passwords do not match',
    path: ['confirmPassword'],
  });

type FormData = z.infer<typeof schema>;

export function ResetPasswordPage() {
  const { updatePassword, session } = useAuth();
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const [error, setError] = useState<string | null>(() => {
    const rawHash =
      typeof window !== 'undefined' && window.location.hash.startsWith('#')
        ? window.location.hash.slice(1)
        : '';
    const hashParams = new URLSearchParams(rawHash);
    const errParam = searchParams.get('error') || hashParams.get('error');
    const errCode = searchParams.get('error_code') || hashParams.get('error_code');
    const errDesc = searchParams.get('error_description') || hashParams.get('error_description');
    if (errParam || errCode || errDesc) {
      return errCode === 'otp_expired' || /expired|invalid/i.test(errDesc ?? '')
        ? 'Your password reset link has expired or is invalid. Please request a new reset link.'
        : 'Could not validate the password reset link. Please request a new one.';
    }
    return null;
  });
  const [showPassword, setShowPassword] = useState(false);

  useEffect(() => {
    const code = searchParams.get('code');
    const rawHash =
      typeof window !== 'undefined' && window.location.hash.startsWith('#')
        ? window.location.hash.slice(1)
        : '';
    const hashParams = new URLSearchParams(rawHash);
    const accessToken = hashParams.get('access_token');
    const refreshToken = hashParams.get('refresh_token');

    if (session || (!code && !(accessToken && refreshToken))) return;

    let cancelled = false;
    const restoreSession = async () => {
      if (code) {
        const { error: exchangeErr } = await supabase.auth.exchangeCodeForSession(code);
        if (!cancelled && exchangeErr) {
          setError('Your password reset link has expired or was opened in another browser.');
        }
        return;
      }
      if (accessToken && refreshToken) {
        const { error: setErr } = await supabase.auth.setSession({
          access_token: accessToken,
          refresh_token: refreshToken,
        });
        if (!cancelled && setErr) {
          setError('Your password reset link has expired or is invalid.');
        }
      }
    };
    void restoreSession();
    return () => {
      cancelled = true;
    };
  }, [searchParams, session]);

  const {
    register,
    handleSubmit,
    formState: { errors, isSubmitting },
  } = useForm<FormData>({
    resolver: zodResolver(schema),
  });

  const onSubmit = async (data: FormData) => {
    setError(null);
    if (!session) {
      setError('Your password reset session has expired. Please request a new reset link.');
      return;
    }
    const { error: updateErr } = await updatePassword(data.password);
    if (updateErr) {
      setError('Could not update password. The link may have expired.');
      return;
    }
    await supabase.auth.signOut({ scope: 'others' }).catch(() => {});
    navigate(ROUTES.home, { replace: true });
  };

  return (
    <div className="safe-screen flex min-h-[100dvh] items-center justify-center px-4 py-6">
      <div className="w-full max-w-sm">
        <div className="mb-8 text-center">
          <Logo size={36} className="mx-auto mb-4" />
          <h1 className="text-primary text-xl font-bold">Set new password</h1>
        </div>
        <div className="card-elevated rounded-3xl p-5 sm:p-6">
          {error && (
            <div className="mb-4">
              <ErrorMessage message={error} />
            </div>
          )}
          <form onSubmit={handleSubmit(onSubmit)} className="space-y-4" noValidate>
            <div>
              <label
                htmlFor="password"
                className="text-secondary mb-1 block text-xs font-semibold tracking-wide uppercase"
              >
                New password
              </label>
              <div className="relative">
                <Lock
                  size={16}
                  className="text-muted pointer-events-none absolute top-1/2 left-3.5 -translate-y-1/2"
                />
                <input
                  {...register('password')}
                  id="password"
                  type={showPassword ? 'text' : 'password'}
                  autoComplete="new-password"
                  className="input pr-10 pl-10"
                  placeholder="Min 8 chars, 1 uppercase, 1 number"
                />
                <button
                  type="button"
                  onClick={() => setShowPassword(!showPassword)}
                  className="text-muted hover:text-primary absolute top-1/2 right-3 -translate-y-1/2 p-1"
                  aria-label={showPassword ? 'Hide password' : 'Show password'}
                >
                  {showPassword ? <EyeOff size={16} /> : <Eye size={16} />}
                </button>
              </div>
              {errors.password && (
                <p className="mt-1 text-xs text-[rgb(var(--color-negative))]">
                  {errors.password.message}
                </p>
              )}
            </div>
            <div>
              <label
                htmlFor="confirmPassword"
                className="text-secondary mb-1 block text-xs font-semibold tracking-wide uppercase"
              >
                Confirm password
              </label>
              <div className="relative">
                <Lock
                  size={16}
                  className="text-muted pointer-events-none absolute top-1/2 left-3.5 -translate-y-1/2"
                />
                <input
                  {...register('confirmPassword')}
                  id="confirmPassword"
                  type={showPassword ? 'text' : 'password'}
                  autoComplete="new-password"
                  className="input pl-10"
                  placeholder="Repeat password"
                />
              </div>
              {errors.confirmPassword && (
                <p className="mt-1 text-xs text-[rgb(var(--color-negative))]">
                  {errors.confirmPassword.message}
                </p>
              )}
            </div>
            <button type="submit" className="btn-primary w-full" disabled={isSubmitting}>
              {isSubmitting ? <Spinner size={18} /> : null}
              Update password
            </button>
          </form>
        </div>
        <Link
          to={ROUTES.forgotPassword}
          className="text-muted mt-6 block text-center text-sm hover:underline"
        >
          Request a new reset link
        </Link>
      </div>
    </div>
  );
}
