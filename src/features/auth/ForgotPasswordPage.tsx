import { useEffect, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { z } from 'zod';
import { Mail, CheckCircle } from 'lucide-react';
import { useAuth } from './AuthContext';
import { isSafeRedirect, sanitizeRedirect } from '../../lib/safeRedirect';
import {
  formatRateLimitMessage,
  getCooldownRemainingSeconds,
  RATE_LIMITS,
  setCooldownSeconds,
} from '../../lib/rateLimiter';
import { ROUTES } from '../../app/routes';
import { Logo } from '../../components/brand/Logo';
import { ErrorMessage } from '../../components/ui/ErrorMessage';
import { Spinner } from '../../components/ui/Spinner';

const schema = z.object({
  email: z.string().email('Enter a valid email address'),
});

type FormData = z.infer<typeof schema>;

export function ForgotPasswordPage() {
  const { resetPassword, session } = useAuth();
  const [searchParams] = useSearchParams();
  const rawRedirect = searchParams.get('redirect');
  const safeRedirect = isSafeRedirect(rawRedirect)
    ? sanitizeRedirect(rawRedirect, ROUTES.home)
    : ROUTES.home;
  const backTarget = session
    ? safeRedirect
    : safeRedirect !== ROUTES.home
      ? `${ROUTES.login}?redirect=${encodeURIComponent(safeRedirect)}`
      : ROUTES.login;
  const backLabel = session ? 'Back to app' : 'Back to sign in';
  const [error, setError] = useState<string | null>(null);
  const [sent, setSent] = useState(false);
  const [cooldown, setCooldown] = useState(() =>
    getCooldownRemainingSeconds(RATE_LIMITS.authPasswordReset.persistKey)
  );

  useEffect(() => {
    if (cooldown <= 0) return;
    const timer = setInterval(() => {
      setCooldown((prev) => (prev > 1 ? prev - 1 : 0));
    }, 1000);
    return () => clearInterval(timer);
  }, [cooldown]);

  const {
    register,
    handleSubmit,
    getValues,
    formState: { errors, isSubmitting },
  } = useForm<FormData>({
    resolver: zodResolver(schema),
  });

  const onSubmit = async (data: FormData) => {
    setError(null);
    if (cooldown > 0) {
      setError(formatRateLimitMessage('password reset requests', cooldown));
      return;
    }
    setCooldownSeconds(RATE_LIMITS.authPasswordReset.persistKey, 60);
    setCooldown(60);
    await resetPassword(data.email);
    setSent(true);
  };

  if (sent) {
    return (
      <div className="safe-screen flex min-h-[100dvh] items-center justify-center px-4 py-8">
        <div className="card-elevated w-full max-w-sm rounded-3xl p-6 text-center sm:p-7">
          <div className="mx-auto mb-4 flex h-14 w-14 items-center justify-center rounded-2xl bg-[rgb(var(--color-positive)/0.12)] ring-1 ring-[rgb(var(--color-positive)/0.25)]">
            <CheckCircle size={28} className="text-[rgb(var(--color-positive))]" />
          </div>
          <h1 className="text-primary mb-2 text-xl font-bold tracking-tight">Check your email</h1>
          <p className="text-secondary mb-6 text-sm leading-relaxed">
            If an account exists for <strong className="text-primary">{getValues('email')}</strong>,
            you&apos;ll receive a password reset link.
          </p>
          <Link to={backTarget} className="btn-primary w-full text-center">
            {backLabel}
          </Link>
        </div>
      </div>
    );
  }

  return (
    <div className="safe-screen flex min-h-[100dvh] items-center justify-center px-4 py-8">
      <div className="w-full max-w-[390px]">
        <div className="mb-6 text-center">
          <Logo size={40} className="mx-auto mb-3 shadow-md" />
          <h1 className="text-primary text-2xl font-bold tracking-[-0.025em]">Forgot password</h1>
          <p className="text-muted mt-1 text-sm">We&apos;ll send a reset link</p>
        </div>

        <div className="card-elevated rounded-3xl p-5 sm:p-6">
          {error && (
            <div className="mb-4">
              <ErrorMessage message={error} />
            </div>
          )}

          <form onSubmit={handleSubmit(onSubmit)} className="space-y-4">
            <div>
              <label
                htmlFor="email"
                className="text-secondary mb-1 block text-xs font-semibold tracking-wide uppercase"
              >
                Email
              </label>
              <div className="relative">
                <Mail
                  size={16}
                  className="text-muted pointer-events-none absolute top-1/2 left-3.5 -translate-y-1/2"
                />
                <input
                  {...register('email')}
                  id="email"
                  type="email"
                  autoComplete="email"
                  className="input pl-10"
                  placeholder="you@example.com"
                />
              </div>
              {errors.email && (
                <p className="mt-1 text-xs text-[rgb(var(--color-negative))]">
                  {errors.email.message}
                </p>
              )}
            </div>
            <button
              type="submit"
              className="btn-primary w-full"
              disabled={isSubmitting || cooldown > 0}
            >
              {isSubmitting ? <Spinner size={18} /> : null}
              {cooldown > 0 ? `Wait ${cooldown}s` : 'Send reset link'}
            </button>
          </form>
        </div>

        <Link
          to={backTarget}
          className="text-muted mt-6 block text-center text-sm font-medium hover:underline"
        >
          ← {backLabel}
        </Link>
      </div>
    </div>
  );
}
