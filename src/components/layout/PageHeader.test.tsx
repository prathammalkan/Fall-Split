import { fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it, vi } from 'vitest';
import { PageHeader } from './PageHeader';

describe('PageHeader', () => {
  it('renders title, subtitle, and custom back handler', () => {
    const onBack = vi.fn();
    render(
      <MemoryRouter>
        <PageHeader title="Trip" subtitle="Updated" back={onBack} />
      </MemoryRouter>
    );

    expect(screen.getByRole('heading', { name: 'Trip' })).toBeTruthy();
    expect(screen.getByText('Updated')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Go back' }));
    expect(onBack).toHaveBeenCalledOnce();
  });
});
