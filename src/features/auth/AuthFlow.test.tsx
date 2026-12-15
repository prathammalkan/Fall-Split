import { render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ROUTES } from '../../app/routes';
import { AuthCallbackPage } from './AuthCallbackPage';
import { AuthProvider, useAuth } from './AuthContext';
import { RegisterPage } from './RegisterPage';

const mocks = vi.hoisted(() => ({
  getSession: vi.fn(),
  onAuthStateChange: vi.fn(),
  dbRpc: vi.fn(),
  exchangeCodeForSession: vi.fn(),
  verifyOtp: vi.fn(),
}));

vi.mock('../../lib/supabase', () => ({
  supabase: {
    auth: {
      getSession: mocks.getSession,
      onAuthStateChange: mocks.onAuthStateChange,
      exchangeCodeForSession: mocks.exchangeCodeForSession,
      verifyOtp: mocks.verifyOtp,
      resend: vi.fn(),
      signInWithOAuth: vi.fn(),
      signOut: vi.fn(),
    },
  },
  db: {
    rpc: mocks.dbRpc,
  },
}));

vi.mock('../../lib/platform', () => ({
  getAppPlatform: () => 'web',
  getPublicAppOrigin: () => 'https://fall-split.vercel.app',
  hasNativePushToken: () => false,
  hasRegisteredRemotePushToken: () => false,
  isNativePlatform: () => false,
  startNativeGoogleOAuth: vi.fn(),
  unregisterNativePushToken: vi.fn(),
}));

function ProbeAuthState() {
  const { loading, profileLoading, profile } = useAuth();
  return (
    <div>
      <span data-testid="loading">{String(loading)}</span>
      <span data-testid="profile-loading">{String(profileLoading)}</span>
      <span data-testid="profile-name">{profile?.display_name ?? 'none'}</span>
    </div>
  );
}

describe('Auth flows', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.onAuthStateChange.mockReturnValue({
      data: { subscription: { unsubscribe: vi.fn() } },
    });
  });

  it('keeps profileLoading true while resolving user profile to prevent premature error flash', async () => {
    let resolveProfile: ((val: { data: unknown; error: null }) => void) | undefined;
    mocks.dbRpc.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveProfile = resolve;
        })
    );
    mocks.getSession.mockResolvedValue({
      data: {
        session: {
          user: { id: 'u-1', email: 'pratham@example.com', email_confirmed_at: '2026-01-01' },
        },
      },
      error: null,
    });

    render(
      <AuthProvider>
        <ProbeAuthState />
      </AuthProvider>
    );

    await waitFor(() => {
      expect(screen.getByTestId('loading').textContent).toBe('false');
    });
    expect(screen.getByTestId('profile-loading').textContent).toBe('true');

    resolveProfile?.({
      data: [{ id: 'u-1', username: 'pratham', display_name: 'Pratham' }],
      error: null,
    });

    await waitFor(() => {
      expect(screen.getByTestId('profile-loading').textContent).toBe('false');
    });
    expect(screen.getByTestId('profile-name').textContent).toBe('Pratham');
  });

  it('renders RegisterPage with clean legal links', async () => {
    mocks.getSession.mockResolvedValue({ data: { session: null }, error: null });

    render(
      <MemoryRouter initialEntries={[ROUTES.register]}>
        <AuthProvider>
          <RegisterPage />
        </AuthProvider>
      </MemoryRouter>
    );

    expect(screen.getByRole('heading', { name: 'Create account' })).toBeTruthy();
    const termsLinks = screen.getAllByRole('link', { name: /terms/i });
    const privacyLinks = screen.getAllByRole('link', { name: /privacy/i });
    expect(termsLinks.some((a) => a.getAttribute('href') === ROUTES.terms)).toBe(true);
    expect(privacyLinks.some((a) => a.getAttribute('href') === ROUTES.privacy)).toBe(true);
    await waitFor(() => {
      expect(mocks.getSession).toHaveBeenCalled();
    });
  });

  it('renders expired OTP recovery form on otp_expired callback errors only', async () => {
    mocks.getSession.mockResolvedValue({ data: { session: null }, error: null });

    render(
      <MemoryRouter
        initialEntries={[
          `${ROUTES.authCallback}?error=access_denied&error_code=otp_expired&error_description=Email+link+expired`,
        ]}
      >
        <AuthProvider>
          <AuthCallbackPage />
        </AuthProvider>
      </MemoryRouter>
    );

    await waitFor(() => {
      expect(
        screen.getByRole('heading', { name: /request a new verification link/i })
      ).toBeTruthy();
    });
    expect(screen.getByRole('button', { name: /send new link/i })).toBeTruthy();
  });
});
