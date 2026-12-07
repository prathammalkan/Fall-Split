import { fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AppShell } from './AppShell';

const mocks = vi.hoisted(() => ({
  status: {
    isOnline: true,
    isSyncing: false,
    syncError: null as string | null,
    pendingCount: 0,
    conflictCount: 0,
    lastSyncCount: 0,
    retrySync: vi.fn().mockResolvedValue(undefined),
    refreshQueueStatus: vi.fn().mockResolvedValue(undefined),
  },
}));

vi.mock('../../hooks/useOnlineStatus', () => ({
  useOnlineStatus: () => mocks.status,
}));

vi.mock('../../context/AuthContext', () => ({
  useAuth: () => ({ user: { id: 'u1' } }),
}));

vi.mock('../../lib/offlineQueue', () => ({
  getAllOperations: vi.fn().mockResolvedValue([]),
  retryOperation: vi.fn().mockResolvedValue(undefined),
  deleteOperation: vi.fn().mockResolvedValue(undefined),
}));

describe('AppShell', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.status = {
      isOnline: true,
      isSyncing: false,
      syncError: null,
      pendingCount: 0,
      conflictCount: 0,
      lastSyncCount: 0,
      retrySync: vi.fn().mockResolvedValue(undefined),
      refreshQueueStatus: vi.fn().mockResolvedValue(undefined),
    };
  });

  it('shows BottomNav on regular routes and hides it on full-screen form routes', () => {
    const { unmount } = render(
      <MemoryRouter initialEntries={['/']}>
        <AppShell>
          <div>Main Home</div>
        </AppShell>
      </MemoryRouter>
    );
    expect(screen.getByRole('navigation', { name: 'Main navigation' })).toBeTruthy();
    unmount();

    render(
      <MemoryRouter initialEntries={['/expenses/new']}>
        <AppShell>
          <div>New Expense</div>
        </AppShell>
      </MemoryRouter>
    );
    expect(screen.queryByRole('navigation', { name: 'Main navigation' })).toBeNull();
  });

  it('shows conflict banner separated from retryable sync items and opens outbox modal on Review', async () => {
    mocks.status.conflictCount = 1;
    mocks.status.pendingCount = 0;

    render(
      <MemoryRouter initialEntries={['/']}>
        <AppShell>
          <div>Content</div>
        </AppShell>
      </MemoryRouter>
    );

    expect(screen.getByText(/1 offline expense needs attention/i)).toBeTruthy();
    expect(screen.queryByText(/Sync 1 queued/i)).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Review' }));
    expect(await screen.findByRole('dialog', { name: 'Offline queue and outbox' })).toBeTruthy();
  });

  it('resets scroll position to top when navigating between routes', () => {
    document.documentElement.scrollTop = 240;
    const scrollSpy = vi.spyOn(window, 'scrollTo');

    render(
      <MemoryRouter initialEntries={['/profile']}>
        <AppShell>
          <div>Profile</div>
        </AppShell>
      </MemoryRouter>
    );

    expect(document.documentElement.scrollTop).toBe(0);
    expect(scrollSpy).toHaveBeenCalledWith({ top: 0, left: 0, behavior: 'auto' });
  });
});
