import React, { useEffect, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { z } from 'zod';
import { Mail, Lock, Eye, EyeOff } from 'lucide-react';
import { useAuth } from './AuthContext';
import {
  checkRateLimit,
  formatRateLimitMessage,
  getCooldownRemainingSeconds,
  RATE_LIMITS,
  recordRateLimitHit,
  setCooldownSeconds,
} from '../../lib/rateLimiter';
import { isSafeRedirect, sanitizeRedirect } from '../../lib/safeRedirect';
import { ROUTES } from '../../app/routes';
import { Logo } from '../../components/brand/Logo';
import { ErrorMessage } from '../../components/ui/ErrorMessage';
import { Spinner } from '../../components/ui/Spinner';
import { LegalLinks } from '../legal/LegalPages';

const emailSchema = z.string().email('Enter a valid email address');

const schema = z.object({
  email: emailSchema,
  password: z.string().min(8, 'Password must be at least 8 characters'),
});

type FormData = z.infer<typeof schema>;

export function LoginPage() {
  const {
    signInWithEmail,
    signInWithMagicLink,
    signInWithGoogle,
    accountDeactivated,
    clearDeactivatedNotice,
  } = useAuth();
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const [authMode, setAuthMode] = useState<'password' | 'magic'>('password');
  const [error, setError] = useState<string | null>(() =>
    searchParams.get('deactivated') === '1'
      ? 'This account was deleted or deactivated and can no longer be used. Please create a new account.'
      : null
  );
  const [magicLinkSent, setMagicLinkSent] = useState(false);
  const [emailText, setEmailText] = useState('');
  const [sentEmail, setSentEmail] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [magicLoading, setMagicLoading] = useState(false);
  const [magicCooldown, setMagicCooldown] = useState(() =>
    getCooldownRemainingSeconds(RATE_LIMITS.authMagicLink.persistKey)
  );
  const [googleLoading, setGoogleLoading] = useState(false);

  useEffect(() => {
    if (!accountDeactivated) return;
    void Promise.resolve().then(() => {
      setError(
        'This account was deleted or deactivated and can no longer be used. Please create a new account.'
      );
      clearDeactivatedNotice?.();
    });
  }, [accountDeactivated, clearDeactivatedNotice]);

  useEffect(() => {
    if (magicCooldown <= 0) return;
    const timer = setInterval(() => {
      setMagicCooldown((prev) => (prev > 1 ? prev - 1 : 0));
    }, 1000);
    return () => clearInterval(timer);
  }, [magicCooldown]);

  useEffect(() => {
    const resetOAuthLoading = () => setGoogleLoading(false);
    const handleVisibility = () => {
      if (document.visibilityState === 'visible') setGoogleLoading(false);
    };
    window.addEventListener('pageshow', resetOAuthLoading);
    window.addEventListener('fs:native-browser-finished', resetOAuthLoading);
    document.addEventListener('visibilitychange', handleVisibility);
    return () => {
      window.removeEventListener('pageshow', resetOAuthLoading);
      window.removeEventListener('fs:native-browser-finished', resetOAuthLoading);
      document.removeEventListener('visibilitychange', handleVisibility);
    };
  }, []);

  const rawRedirect = searchParams.get('redirect');
  const redirectTo = isSafeRedirect(rawRedirect)
    ? sanitizeRedirect(rawRedirect, ROUTES.home)
    : ROUTES.home;
  const redirectQuery =
    redirectTo !== ROUTES.home ? `?redirect=${encodeURIComponent(redirectTo)}` : '';

  const {
    register,
    handleSubmit,
    trigger,
    formState: { errors, isSubmitting },
  } = useForm<FormData>({
    resolver: zodResolver(schema),
    defaultValues: { email: '', password: '' },
  });

  const onSubmit = async (data: FormData) => {
    setError(null);
    const limitStatus = checkRateLimit('authSignIn', RATE_LIMITS.authSignIn);
    if (!limitStatus.allowed) {
      setError(formatRateLimitMessage('sign-in attempts', limitStatus.retryAfterSeconds));
      return;
    }
    const { error: signInErr } = await signInWithEmail(data.email, data.password);
    if (signInErr) {
      recordRateLimitHit('authSignIn', RATE_LIMITS.authSignIn);
      setError('Invalid email or password. Please try again.');
      return;
    }
    navigate(redirectTo, { replace: true });
  };

  const saveRedirectForPostAuth = () => {
    if (redirectTo && redirectTo !== ROUTES.home) {
      try {
        sessionStorage.setItem('post_auth_redirect', redirectTo);
      } catch {
        // Ignore restricted storage
      }
    }
  };

  const handleMagicLink = async (e: React.FormEvent) => {
    e.preventDefault();
    const isValidEmail = await trigger('email');
    const trimmedEmail = emailText.trim();
    if (!isValidEmail || !emailSchema.safeParse(trimmedEmail).success) return;

    if (magicCooldown > 0) {
      setError(formatRateLimitMessage('magic link requests', magicCooldown));
      return;
    }
    saveRedirectForPostAuth();
    setMagicLoading(true);
    setError(null);
    const { error: magicErr } = await signInWithMagicLink(trimmedEmail, redirectTo);
    setMagicLoading(false);
    if (magicErr) {
      if (
        magicErr.message?.toLowerCase().includes('rate limit') ||
        magicErr.message?.includes('429')
      ) {
        setCooldownSeconds(RATE_LIMITS.authMagicLink.persistKey, 60);
        setMagicCooldown(60);
        setError('Too many magic link requests. Please wait 60s before trying again.');
      } else {
        setError('Could not send magic link. Try again.');
      }
      return;
    }
    setCooldownSeconds(RATE_LIMITS.authMagicLink.persistKey, 60);
    setMagicCooldown(60);
    setSentEmail(trimmedEmail);
    setMagicLinkSent(true);
  };

  const handleGoogle = async () => {
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      setError('You are currently offline. Connect to the internet to continue with Google.');
      return;
    }
    saveRedirectForPostAuth();
    setGoogleLoading(true);
    setError(null);
    const { error: googleErr } = await signInWithGoogle(redirectTo);
    if (googleErr) {
      setError('Google sign-in failed. Check your OAuth configuration.');
      setGoogleLoading(false);
    }
  };

  if (magicLinkSent) {
    return (
      <div className="safe-screen flex min-h-[100dvh] items-center justify-center px-4 py-8">
        <div className="card-elevated w-full max-w-sm rounded-3xl p-6 text-center sm:p-7">
          <div className="mx-auto mb-5 flex h-16 w-16 items-center justify-center rounded-2xl bg-[rgb(var(--color-positive)/0.12)] ring-1 ring-[rgb(var(--color-positive)/0.25)]">
            <Mail size={30} className="text-[rgb(var(--color-positive))]" />
          </div>
          <h1 className="text-primary mb-2 text-2xl font-bold tracking-tight">Check your email</h1>
          <p className="text-secondary mb-6 text-sm leading-relaxed">
            We sent a sign-in link to <strong className="text-primary">{sentEmail}</strong>. Click
            the link to sign in — it expires in 1 hour.
          </p>
          <button
            type="button"
            onClick={() => setMagicLinkSent(false)}
            className="btn-ghost text-muted w-full"
          >
            ← Use a different method
          </button>
          <div className="mt-8">
            <LegalLinks />
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="safe-screen flex min-h-[100dvh] items-center justify-center px-4 py-8">
      <div className="w-full max-w-[390px]">
        <div className="mb-6 text-center">
          <Logo size={42} className="mx-auto mb-3 shadow-md" />
          <h1 className="text-primary text-2xl font-bold tracking-[-0.025em]">Sign in</h1>
          <p className="text-muted mt-1 text-sm">Fall Split · Simple INR bill splitting</p>
        </div>

        <div className="card-elevated rounded-3xl p-5 sm:p-6">
          {error && (
            <div className="mb-4">
              <ErrorMessage message={error} />
            </div>
          )}

          <button
            type="button"
            onClick={handleGoogle}
            className="btn-secondary w-full font-semibold"
            disabled={googleLoading}
          >
            {googleLoading ? (
              <Spinner size={16} />
            ) : (
              <svg width="18" height="18" viewBox="0 0 18 18" fill="none" aria-hidden="true">
                <path
                  d="M17.64 9.2c0-.637-.057-1.251-.164-1.84H9v3.481h4.844c-.209 1.125-.843 2.078-1.796 2.717v2.258h2.908c1.702-1.567 2.684-3.875 2.684-6.615z"
                  fill="#4285F4"
                />
                <path
                  d="M9 18c2.43 0 4.467-.806 5.956-2.184l-2.908-2.258c-.806.54-1.837.86-3.048.86-2.344 0-4.328-1.584-5.036-3.711H.957v2.332C2.438 15.983 5.482 18 9 18z"
                  fill="#34A853"
                />
                <path
                  d="M3.964 10.707c-.18-.54-.282-1.117-.282-1.707s.102-1.167.282-1.707V4.961H.957C.347 6.175 0 7.55 0 9s.348 2.825.957 4.039l3.007-2.332z"
                  fill="#FBBC05"
                />
                <path
                  d="M9 3.58c1.321 0 2.508.454 3.44 1.345l2.582-2.58C13.463.891 11.426 0 9 0 5.482 0 2.438 2.017.957 4.961L3.964 7.293C4.672 5.166 6.656 3.58 9 3.58z"
                  fill="#EA4335"
                />
              </svg>
            )}
            Continue with Google
          </button>

          <div className="relative my-4">
            <div className="absolute inset-0 flex items-center">
              <div className="w-full border-t border-[var(--surface-glass-border)]" />
            </div>
            <div className="relative flex justify-center text-xs">
              <span className="text-muted bg-[rgb(var(--color-bg-secondary))] px-3">or</span>
            </div>
          </div>

          <div role="tablist" aria-label="Sign-in mode" className="segmented mb-4 grid-cols-2">
            <button
              type="button"
              role="tab"
              aria-selected={authMode === 'password'}
              onClick={() => {
                setAuthMode('password');
                setError(null);
              }}
              className={`segmented-item ${
                authMode === 'password' ? 'segmented-item-active' : 'text-secondary'
              }`}
            >
              Password
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={authMode === 'magic'}
              onClick={() => {
                setAuthMode('magic');
                setError(null);
              }}
              className={`segmented-item ${
                authMode === 'magic' ? 'segmented-item-active' : 'text-secondary'
              }`}
            >
              Magic link
            </button>
          </div>

          <form
            onSubmit={authMode === 'password' ? handleSubmit(onSubmit) : handleMagicLink}
            className="space-y-3.5"
            noValidate
          >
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
                  {...register('email', {
                    onChange: (e: React.ChangeEvent<HTMLInputElement>) =>
                      setEmailText(e.target.value),
                  })}
                  id="email"
                  type="email"
                  autoComplete="email"
                  className="input pl-10"
                  placeholder="you@example.com"
                  aria-invalid={!!errors.email}
                  aria-describedby={errors.email ? 'email-error' : undefined}
                />
              </div>
              {errors.email && (
                <p id="email-error" className="mt-1 text-xs text-[rgb(var(--color-negative))]">
                  {errors.email.message}
                </p>
              )}
            </div>

            {authMode === 'password' ? (
              <>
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
                      autoComplete="current-password"
                      className="input pr-10 pl-10"
                      placeholder="••••••••"
                      aria-invalid={!!errors.password}
                      aria-describedby={errors.password ? 'password-error' : undefined}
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
                    <p
                      id="password-error"
                      className="mt-1 text-xs text-[rgb(var(--color-negative))]"
                    >
                      {errors.password.message}
                    </p>
                  )}
                </div>

                <div className="flex justify-end">
                  <Link
                    to={`${ROUTES.forgotPassword}${redirectQuery}`}
                    className="text-muted text-xs font-medium hover:text-[rgb(var(--color-accent-text))]"
                  >
                    Forgot password?
                  </Link>
                </div>

                <button type="submit" className="btn-primary w-full" disabled={isSubmitting}>
                  {isSubmitting ? <Spinner size={18} /> : null}
                  Sign in
                </button>
              </>
            ) : (
              <button
                type="submit"
                className="btn-primary w-full"
                disabled={magicLoading || magicCooldown > 0 || !emailText.trim()}
              >
                {magicLoading ? <Spinner size={16} /> : <Mail size={16} />}
                {magicCooldown > 0 ? `Resend link in ${magicCooldown}s` : 'Send magic link'}
              </button>
            )}
          </form>
        </div>

        <p className="text-muted mt-6 text-center text-sm">
          No account?{' '}
          <Link
            to={`${ROUTES.register}${redirectQuery}`}
            className="font-semibold text-[rgb(var(--color-accent-text))] hover:underline"
          >
            Create one
          </Link>
        </p>
        <div className="mt-5">
          <LegalLinks />
        </div>
      </div>
    </div>
  );
}
