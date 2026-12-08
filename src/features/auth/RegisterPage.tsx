import { useEffect, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { z } from 'zod';
import { Mail, Lock, User, Eye, EyeOff, RefreshCw } from 'lucide-react';
import { useAuth } from './AuthContext';
import { consumeRateLimit, formatRateLimitMessage, RATE_LIMITS } from '../../lib/rateLimiter';
import { isSafeRedirect, sanitizeRedirect } from '../../lib/safeRedirect';
import { ROUTES } from '../../app/routes';
import { Logo } from '../../components/brand/Logo';
import { ErrorMessage } from '../../components/ui/ErrorMessage';
import { Spinner } from '../../components/ui/Spinner';
import { LegalLinks } from '../legal/LegalPages';

const REG_RESEND_STORAGE_KEY = 'fs_reg_resend_cd';

function getStoredCooldown(): number {
  try {
    const raw = sessionStorage.getItem(REG_RESEND_STORAGE_KEY);
    if (raw) {
      const expiresAt = Number(raw);
      if (Number.isFinite(expiresAt) && expiresAt > Date.now()) {
        return Math.ceil((expiresAt - Date.now()) / 1000);
      }
    }
  } catch {
    // Ignore storage unavailability
  }
  return 0;
}

function persistCooldown(seconds: number) {
  try {
    sessionStorage.setItem(REG_RESEND_STORAGE_KEY, String(Date.now() + seconds * 1000));
  } catch {
    // Ignore storage unavailability
  }
}

const schema = z
  .object({
    displayName: z.string().min(1, 'Name is required').max(60, 'Name too long'),
    email: z.string().email('Enter a valid email address'),
    password: z
      .string()
      .min(8, 'At least 8 characters')
      .regex(/[A-Z]/, 'Include an uppercase letter')
      .regex(/[0-9]/, 'Include a number'),
    confirmPassword: z.string(),
  })
  .refine((d) => d.password === d.confirmPassword, {
    message: 'Passwords do not match',
    path: ['confirmPassword'],
  });

type FormData = z.infer<typeof schema>;

export function RegisterPage() {
  const { signUp, resendVerificationEmail } = useAuth();
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const [error, setError] = useState<string | null>(null);
  const [showPassword, setShowPassword] = useState(false);
  const [registered, setRegistered] = useState(false);
  const [registeredEmail, setRegisteredEmail] = useState('');
  const [resendLoading, setResendLoading] = useState(false);
  const [resendSuccess, setResendSuccess] = useState(false);
  const [resendError, setResendError] = useState<string | null>(null);
  const [resendCooldown, setResendCooldown] = useState(() => getStoredCooldown());

  useEffect(() => {
    if (resendCooldown <= 0) return;
    const timer = setInterval(() => {
      setResendCooldown((prev) => (prev > 1 ? prev - 1 : 0));
    }, 1000);
    return () => clearInterval(timer);
  }, [resendCooldown]);

  const {
    register,
    handleSubmit,
    formState: { errors, isSubmitting },
  } = useForm<FormData>({
    resolver: zodResolver(schema),
  });

  const onSubmit = async (data: FormData) => {
    setError(null);
    const limitResult = consumeRateLimit('authSignIn', RATE_LIMITS.authSignIn);
    if (!limitResult.allowed) {
      setError(formatRateLimitMessage('registration attempts', limitResult.retryAfterSeconds));
      return;
    }
    const rawRedirect = searchParams.get('redirect');
    const redirectTo = isSafeRedirect(rawRedirect)
      ? sanitizeRedirect(rawRedirect, ROUTES.home)
      : ROUTES.home;
    if (redirectTo !== ROUTES.home) {
      try {
        sessionStorage.setItem('post_auth_redirect', redirectTo);
      } catch {
        // Ignore storage errors
      }
    }
    const { error: signUpErr } = await signUp(
      data.email,
      data.password,
      data.displayName,
      redirectTo
    );
    if (signUpErr) {
      if (
        signUpErr.message?.toLowerCase().includes('rate limit') ||
        signUpErr.message?.includes('429')
      ) {
        setError('Too many registration attempts. Please wait a moment before trying again.');
      } else {
        setError('Could not create account. Please check your details or try signing in.');
      }
      return;
    }
    setRegisteredEmail(data.email);
    setRegistered(true);
  };

  const handleResend = async () => {
    if (resendCooldown > 0 || resendLoading || !registeredEmail) return;
    setResendLoading(true);
    setResendError(null);
    setResendSuccess(false);

    const rawRedirect = searchParams.get('redirect');
    const redirectTo = isSafeRedirect(rawRedirect) ? sanitizeRedirect(rawRedirect) : undefined;

    const { error: resendErr } = await resendVerificationEmail(registeredEmail, redirectTo);
    setResendLoading(false);

    if (resendErr) {
      if (
        resendErr.message?.toLowerCase().includes('rate limit') ||
        resendErr.message?.includes('429')
      ) {
        setResendError('Please wait before requesting another verification email.');
        setResendCooldown(60);
        persistCooldown(60);
      } else {
        setResendError('Could not resend verification email. Please try again later.');
      }
      return;
    }

    setResendSuccess(true);
    setResendCooldown(60);
    persistCooldown(60);
  };

  if (registered) {
    return (
      <div className="safe-screen flex min-h-[100dvh] items-center justify-center px-4 py-8">
        <div className="card-elevated w-full max-w-sm rounded-3xl p-6 text-center sm:p-7">
          <div className="mx-auto mb-5 flex h-16 w-16 items-center justify-center rounded-2xl bg-[rgb(var(--color-positive)/0.12)] ring-1 ring-[rgb(var(--color-positive)/0.25)]">
            <Mail size={30} className="text-[rgb(var(--color-positive))]" />
          </div>
          <h1 className="text-primary mb-2 text-2xl font-bold tracking-tight">Verify your email</h1>
          <p className="text-secondary mb-2 text-sm leading-relaxed">
            We sent a verification link to{' '}
            <strong className="text-primary font-semibold">{registeredEmail}</strong>.
          </p>
          <p className="text-muted mb-4 text-xs">
            Open the link in your email to activate your account and start splitting expenses.
          </p>

          <div className="mb-5 rounded-2xl border border-[rgb(var(--color-border))] bg-[rgb(var(--color-bg-tertiary)/0.55)] p-4 text-left">
            <p className="text-secondary mb-1 text-xs font-semibold">
              Didn&apos;t receive the email?
            </p>
            <p className="text-muted mb-3 text-xs">
              Check your spam or junk folder, or request a new verification link below.
            </p>

            {resendSuccess && (
              <p className="mb-2 text-xs text-[rgb(var(--color-positive))]" role="status">
                Verification link resent! Please check your inbox.
              </p>
            )}
            {resendError && (
              <p className="mb-2 text-xs text-[rgb(var(--color-negative))]" role="alert">
                {resendError}
              </p>
            )}

            <button
              type="button"
              onClick={handleResend}
              disabled={resendLoading || resendCooldown > 0}
              className="btn-secondary flex w-full items-center justify-center gap-2 py-2 text-xs"
            >
              {resendLoading ? (
                <>
                  <Spinner size={14} />
                  <span>Sending...</span>
                </>
              ) : resendCooldown > 0 ? (
                <span>Resend in {resendCooldown}s</span>
              ) : (
                <>
                  <RefreshCw size={14} />
                  <span>Resend verification email</span>
                </>
              )}
            </button>
          </div>

          <button
            onClick={() => {
              const rawRedirect = searchParams.get('redirect');
              const redirectTo = isSafeRedirect(rawRedirect)
                ? sanitizeRedirect(rawRedirect, ROUTES.home)
                : ROUTES.home;
              navigate(
                redirectTo !== ROUTES.home
                  ? `${ROUTES.login}?redirect=${encodeURIComponent(redirectTo)}`
                  : ROUTES.login
              );
            }}
            className="btn-primary w-full"
          >
            Back to sign in
          </button>
          <div className="mt-6">
            <LegalLinks />
          </div>
        </div>
      </div>
    );
  }

  const rawRedirectParam = searchParams.get('redirect');
  const safeRedirectParam = isSafeRedirect(rawRedirectParam)
    ? sanitizeRedirect(rawRedirectParam, ROUTES.home)
    : ROUTES.home;
  const redirectQuery =
    safeRedirectParam !== ROUTES.home ? `?redirect=${encodeURIComponent(safeRedirectParam)}` : '';

  return (
    <div className="safe-screen flex min-h-[100dvh] items-center justify-center px-4 py-8">
      <div className="w-full max-w-[390px]">
        <div className="mb-6 text-center">
          <Logo size={42} className="mx-auto mb-3 shadow-md" />
          <h1 className="text-primary text-2xl font-bold tracking-[-0.025em]">Create account</h1>
          <p className="text-muted mt-1 text-sm">Split bills cleanly with friends</p>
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
                htmlFor="displayName"
                className="text-secondary mb-1 block text-xs font-semibold tracking-wide uppercase"
              >
                Name
              </label>
              <div className="relative">
                <User
                  size={16}
                  className="text-muted pointer-events-none absolute top-1/2 left-3.5 -translate-y-1/2"
                />
                <input
                  {...register('displayName')}
                  id="displayName"
                  type="text"
                  autoComplete="name"
                  className="input pl-10"
                  placeholder="Your name"
                  aria-invalid={!!errors.displayName}
                />
              </div>
              {errors.displayName && (
                <p className="mt-1 text-xs text-[rgb(var(--color-negative))]">
                  {errors.displayName.message}
                </p>
              )}
            </div>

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
                  aria-invalid={!!errors.email}
                />
              </div>
              {errors.email && (
                <p className="mt-1 text-xs text-[rgb(var(--color-negative))]">
                  {errors.email.message}
                </p>
              )}
            </div>

            <div>
              <label
                htmlFor="password"
                className="text-secondary mb-1 block text-xs font-semibold tracking-wide uppercase"
              >
                Password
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
                  placeholder="8+ chars, 1 uppercase, 1 number"
                  aria-invalid={!!errors.password}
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
                  aria-invalid={!!errors.confirmPassword}
                />
              </div>
              {errors.confirmPassword && (
                <p className="mt-1 text-xs text-[rgb(var(--color-negative))]">
                  {errors.confirmPassword.message}
                </p>
              )}
            </div>

            <p className="text-muted text-xs leading-relaxed">
              By creating an account, you agree to our{' '}
              <Link
                to={ROUTES.terms}
                className="font-medium whitespace-nowrap text-[rgb(var(--color-accent-text))] underline underline-offset-2"
              >
                Terms &amp; Conditions
              </Link>{' '}
              and{' '}
              <Link
                to={ROUTES.privacy}
                className="font-medium whitespace-nowrap text-[rgb(var(--color-accent-text))] underline underline-offset-2"
              >
                Privacy Policy
              </Link>
              .
            </p>

            <button type="submit" className="btn-primary w-full" disabled={isSubmitting}>
              {isSubmitting ? <Spinner size={18} /> : null}
              Create account
            </button>
          </form>
        </div>

        <p className="text-muted mt-6 text-center text-sm">
          Already have an account?{' '}
          <Link
            to={`${ROUTES.login}${redirectQuery}`}
            className="font-semibold text-[rgb(var(--color-accent-text))] hover:underline"
          >
            Sign in
          </Link>
        </p>
        <div className="mt-5">
          <LegalLinks />
        </div>
      </div>
    </div>
  );
}
