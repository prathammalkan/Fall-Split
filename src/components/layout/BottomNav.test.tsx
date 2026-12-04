import { fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it, vi } from 'vitest';
import { BottomNav } from './BottomNav';

describe('BottomNav floating dock', () => {
  it('marks the active route (including /friends under People) with aria-current="page"', () => {
    render(
      <MemoryRouter initialEntries={['/friends']}>
        <BottomNav />
      </MemoryRouter>
    );

    expect(screen.getByRole('link', { name: 'People' }).getAttribute('aria-current')).toBe('page');
    expect(screen.getByRole('link', { name: 'Home' }).getAttribute('aria-current')).toBeNull();
  });

  it('dispatches quick split event when Split dock button is pressed', () => {
    const listener = vi.fn();
    window.addEventListener('fs:open-quick-split', listener);
    try {
      render(
        <MemoryRouter initialEntries={['/']}>
          <BottomNav />
        </MemoryRouter>
      );

      fireEvent.click(screen.getByRole('button', { name: 'Quick split expense' }));
      expect(listener).toHaveBeenCalledTimes(1);
    } finally {
      window.removeEventListener('fs:open-quick-split', listener);
    }
  });
});
