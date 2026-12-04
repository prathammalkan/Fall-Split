import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { SettlementsPage } from './SettlementsPage';

const mocks = vi.hoisted(() => ({
  from: vi.fn(),
  dbRpc: vi.fn(),
  user: { id: 'current-user' },
}));

vi.mock('../../context/AuthContext', () => ({
  useAuth: () => ({ user: mocks.user }),
}));

vi.mock('../../lib/supabase', () => ({
  supabase: { from: mocks.from },
  db: { rpc: mocks.dbRpc },
}));

describe('SettlementsPage', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.dbRpc.mockImplementation((fn: string) => {
      if (fn === 'get_settlement_recipient_upis') {
        return Promise.resolve({ data: [], error: null });
      }
      return Promise.resolve({ data: 'ok', error: null });
    });
  });

  it('renders nullable deleted payer/recipient safely without crashing and allows confirmation', async () => {
    mocks.from.mockImplementation(() => {
      const builder: Record<string, unknown> = {};
      builder.select = vi.fn(() => builder);
      builder.or = vi.fn(() => builder);
      builder.order = vi.fn(() =>
        Promise.resolve({
          data: [
            {
              id: 'set-del-1',
              payer_id: 'deleted-user',
              recipient_id: 'current-user',
              amount_paise: 30000,
              currency: 'INR',
              group_id: 'grp-1',
              status: 'proposed',
              payment_method: null,
              upi_ref: null,
              notes: null,
              proposed_at: '2026-10-20T00:00:00Z',
              confirmed_at: null,
              cancelled_at: null,
              rejected_at: null,
              created_at: '2026-10-20T00:00:00Z',
              updated_at: '2026-10-20T00:00:00Z',
              payer: null,
              recipient: { id: 'current-user', display_name: 'Me', avatar_url: null },
            },
          ],
          error: null,
        })
      );
      return builder;
    });

    render(
      <MemoryRouter>
        <SettlementsPage />
      </MemoryRouter>
    );

    expect((await screen.findAllByText(/Deleted User/)).length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText(/Group settlement/)).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Confirm received' }));

    await waitFor(() => {
      expect(mocks.dbRpc).toHaveBeenCalledWith('respond_to_settlement', {
        p_settlement_id: 'set-del-1',
        p_action: 'confirm',
      });
    });
  });
});
