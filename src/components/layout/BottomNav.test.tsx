import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it } from 'vitest';
import { BottomNav } from './BottomNav';

describe('BottomNav', () => {
  it('marks the active route with aria-current="page"', () => {
    render(
      <MemoryRouter initialEntries={['/friends']}>
        <BottomNav />
      </MemoryRouter>
    );

    expect(screen.getByRole('link', { name: 'Friends' }).getAttribute('aria-current')).toBe('page');
    expect(screen.getByRole('link', { name: 'Home' }).getAttribute('aria-current')).toBeNull();
  });
});
