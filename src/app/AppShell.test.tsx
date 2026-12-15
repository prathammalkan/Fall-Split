import { fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AppShell } from './AppShell';
import { PageHeader } from './PageHeader';
import { ROUTES } from './routes';

const mockOnline = vi.hoisted(() => ({ value: true }));

vi.mock('../hooks/useOnlineStatus', () => ({
  useOnlineStatus: () => mockOnline.value,
}));

vi.mock('../features/auth/AuthContext', () => ({
  useAuth: () => ({
    user: { id: 'u-shell' },
    profile: { display_name: 'Pratham Malkan', avatar_url: null },
  }),
}));

describe('AppShell, BottomNav, and PageHeader', () => {
  beforeEach(() => {
    mockOnline.value = true;
  });

  it('renders the 5 canonical bottom navigation tabs with zero legacy routes', () => {
    render(
      <MemoryRouter initialEntries={[ROUTES.home]}>
        <AppShell>
          <div>Dashboard body</div>
        </AppShell>
      </MemoryRouter>
    );

    const nav = screen.getByRole('navigation', { name: 'Main navigation' });
    const links = Array.from(nav.querySelectorAll('a')).map((a) => a.getAttribute('href'));
    expect(links).toEqual([
      ROUTES.home,
      ROUTES.friends,
      ROUTES.newExpense,
      ROUTES.groups,
      ROUTES.profile,
    ]);
    expect(links).not.toContain('/people');
    expect(links).not.toContain('/settlements');
  });

  it('hides bottom navigation on focused full-screen composer routes', () => {
    render(
      <MemoryRouter initialEntries={[ROUTES.newExpense]}>
        <AppShell>
          <div>Composer body</div>
        </AppShell>
      </MemoryRouter>
    );

    expect(screen.queryByRole('navigation', { name: 'Main navigation' })).toBeNull();
  });

  it('shows offline banner when navigator reports offline', () => {
    mockOnline.value = false;

    render(
      <MemoryRouter initialEntries={[ROUTES.friends]}>
        <AppShell>
          <div>Friends</div>
        </AppShell>
      </MemoryRouter>
    );

    expect(screen.getByRole('status').textContent).toContain("You're offline");
  });

  it('navigates cleanly on PageHeader back button click', () => {
    render(
      <MemoryRouter initialEntries={['/friends/u-1']}>
        <Routes>
          <Route
            path="/friends/:id"
            element={<PageHeader title="Priya" subtitle="Refreshing…" back={ROUTES.friends} />}
          />
          <Route path={ROUTES.friends} element={<div>Friends Directory</div>} />
        </Routes>
      </MemoryRouter>
    );

    expect(screen.getByRole('heading', { name: 'Priya' })).toBeTruthy();
    expect(screen.getByText('Refreshing…')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Go back' }));
    expect(screen.getByText('Friends Directory')).toBeTruthy();
  });

  it('shows count of queued offline changes on device when offline', async () => {
    const offlineMod = await import('../lib/offlineSyncQueue');
    await offlineMod.clearAllOfflineMutations();
    await offlineMod.enqueueOfflineMutation('u-shell', 'delete_expense', { p_expense_id: 'exp-q' });
    mockOnline.value = false;

    render(
      <MemoryRouter initialEntries={[ROUTES.home]}>
        <AppShell>
          <div>Home body</div>
        </AppShell>
      </MemoryRouter>
    );

    expect(screen.getByRole('status').textContent).toContain('1 change queued on device');
    await offlineMod.clearAllOfflineMutations();
  });
});
