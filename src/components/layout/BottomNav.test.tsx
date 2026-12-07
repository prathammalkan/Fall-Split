import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it } from 'vitest';
import { BottomNav } from './BottomNav';

describe('BottomNav minimal navigation bar', () => {
  it('marks the active route (including /friends under People) with aria-current="page"', () => {
    render(
      <MemoryRouter initialEntries={['/friends']}>
        <BottomNav />
      </MemoryRouter>
    );

    expect(screen.getByRole('link', { name: 'People' }).getAttribute('aria-current')).toBe('page');
    expect(screen.getByRole('link', { name: 'Home' }).getAttribute('aria-current')).toBeNull();
  });

  it('links directly to Add expense and Account routes cleanly without modal duplication', () => {
    render(
      <MemoryRouter initialEntries={['/']}>
        <BottomNav />
      </MemoryRouter>
    );

    expect(screen.getByRole('link', { name: 'Add expense' }).getAttribute('href')).toBe(
      '/expenses/new'
    );
    expect(screen.getByRole('link', { name: 'Account' }).getAttribute('href')).toBe('/profile');
  });
});
