import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { QuickSplitModal } from './QuickSplitModal';

const mocks = vi.hoisted(() => ({
  from: vi.fn(),
  dbRpc: vi.fn(),
  user: { id: 'user-self-1' },
  profile: { id: 'user-self-1', username: 'me', display_name: 'Pratham', avatar_url: null },
}));

vi.mock('../../context/AuthContext', () => ({
  useAuth: () => ({
    user: mocks.user,
    profile: mocks.profile,
    emailVerified: true,
  }),
}));

vi.mock('../../lib/supabase', () => ({
  supabase: { from: mocks.from },
  db: { rpc: mocks.dbRpc },
}));

function builder(rows: unknown) {
  const b: Record<string, unknown> = {};
  b.select = vi.fn(() => b);
  b.eq = vi.fn(() => b);
  b.or = vi.fn(() => b);
  b.is = vi.fn(() => b);
  b.in = vi.fn(() => b);
  b.then = (resolve: (v: unknown) => unknown) =>
    Promise.resolve({ data: rows, error: null }).then(resolve);
  return b;
}

describe('QuickSplitModal', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.from.mockImplementation((table: string) => {
      if (table === 'friend_requests') {
        return builder([{ sender_id: 'user-self-1', receiver_id: 'friend-1' }]);
      }
      if (table === 'discoverable_profiles') {
        return builder([
          { id: 'friend-1', username: 'alex', display_name: 'Alex Sharma', avatar_url: null },
        ]);
      }
      if (table === 'group_members') {
        return builder([]);
      }
      return builder([]);
    });
    mocks.dbRpc.mockResolvedValue({ data: 'expense-quick-1', error: null });
  });

  it('submits an equal split expense in 3 taps using presets, title chip, and friend chip', async () => {
    const onClose = vi.fn();
    const onCreated = vi.fn();

    render(
      <MemoryRouter>
        <QuickSplitModal onClose={onClose} onCreated={onCreated} />
      </MemoryRouter>
    );

    const alexChip = await screen.findByRole('button', { name: /Alex/i });
    fireEvent.click(alexChip);
    fireEvent.click(screen.getByRole('button', { name: '₹500' }));
    fireEvent.click(screen.getByRole('button', { name: /Dinner/i }));

    expect(screen.getByText(/₹250\.00 \/ person \(2\)/)).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /Split ₹500\.00/i }));

    await waitFor(() => {
      expect(mocks.dbRpc).toHaveBeenCalledWith(
        'create_expense_with_records',
        expect.objectContaining({
          p_expense: expect.objectContaining({
            title: 'Dinner',
            amount_paise: 50000,
            currency: 'INR',
            split_method: 'equal',
            creator_id: 'user-self-1',
          }),
          p_payers: [{ userId: 'user-self-1', amountPaise: 50000 }],
          p_shares: expect.arrayContaining([
            expect.objectContaining({ userId: 'user-self-1', amountPaise: 25000 }),
            expect.objectContaining({ userId: 'friend-1', amountPaise: 25000 }),
          ]),
        })
      );
    });

    expect(onCreated).toHaveBeenCalledOnce();
    expect(onClose).toHaveBeenCalledOnce();
  });
});
