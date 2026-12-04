import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it } from 'vitest';
import { AuthProvider } from '../../context/AuthContext';
import App from '../../App';

describe('legal and support routes', () => {
  it.each([
    ['/privacy', 'Privacy Policy'],
    ['/terms', 'Terms & Conditions'],
    ['/support', 'Contact & Support'],
  ])('renders %s with private-use project notice', async (path, title) => {
    render(
      <MemoryRouter initialEntries={[path]}>
        <AuthProvider>
          <App />
        </AuthProvider>
      </MemoryRouter>
    );

    expect(await screen.findByRole('heading', { name: title }, { timeout: 5000 })).toBeTruthy();
    expect(screen.getByText(/private-use expense-sharing application/i)).toBeTruthy();
    expect(screen.getByText(/Effective date: December 4, 2026/i)).toBeTruthy();
    expect(screen.getByRole('navigation', { name: 'Legal and support' })).toBeTruthy();
  });

  it('publishes Grievance Officer, support email, and DPDP/jurisdiction disclosures', async () => {
    render(
      <MemoryRouter initialEntries={['/privacy']}>
        <AuthProvider>
          <App />
        </AuthProvider>
      </MemoryRouter>
    );

    expect(
      await screen.findByRole('heading', { name: /DPDP Act/i }, { timeout: 5000 })
    ).toBeTruthy();
    expect(screen.getAllByText('Pratham Malkan').length).toBeGreaterThanOrEqual(1);
    expect(screen.getByRole('link', { name: 'karmamusic4462@gmail.com' })).toBeTruthy();
  });
});
