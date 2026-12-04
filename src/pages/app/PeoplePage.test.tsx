import { fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it, vi } from 'vitest';
import { PeoplePage } from './PeoplePage';

vi.mock('./FriendsPage', () => ({
  FriendsPage: ({ embedded }: { embedded?: boolean }) => (
    <div data-testid="friends-panel" data-embedded={String(Boolean(embedded))}>
      Friends Content
    </div>
  ),
}));

vi.mock('./GroupsPage', () => ({
  GroupsPage: ({ embedded }: { embedded?: boolean }) => (
    <div data-testid="groups-panel" data-embedded={String(Boolean(embedded))}>
      Groups Content
    </div>
  ),
}));

describe('PeoplePage unified switcher', () => {
  it('switches cleanly between Friends and Groups without duplicate headers', () => {
    render(
      <MemoryRouter initialEntries={['/people']}>
        <PeoplePage />
      </MemoryRouter>
    );

    expect(screen.getByRole('heading', { name: 'People' })).toBeTruthy();
    expect(screen.getByTestId('friends-panel').getAttribute('data-embedded')).toBe('true');
    expect(screen.getByRole('button', { name: 'Invite friends via QR code or link' })).toBeTruthy();

    fireEvent.click(screen.getByRole('tab', { name: 'Groups' }));

    expect(screen.getByTestId('groups-panel').getAttribute('data-embedded')).toBe('true');
    expect(screen.getByRole('button', { name: 'New group' })).toBeTruthy();
  });
});
