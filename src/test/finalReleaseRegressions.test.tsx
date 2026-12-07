import { render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { isSafeRedirect, sanitizeRedirect } from '../lib/safeRedirect';
import { OfflineOutboxModal } from '../components/ui/OfflineOutboxModal';

const mocks = vi.hoisted(() => ({
  getAllOperations: vi.fn(),
  retryOperation: vi.fn(),
  deleteOperation: vi.fn(),
  user: { id: 'user-abc' },
}));

vi.mock('../context/AuthContext', () => ({
  useAuth: () => ({ user: mocks.user, emailVerified: true }),
}));

vi.mock('../lib/offlineQueue', () => ({
  getAllOperations: mocks.getAllOperations,
  retryOperation: mocks.retryOperation,
  deleteOperation: mocks.deleteOperation,
}));

describe('Final release regression guards', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('sanitizeRedirect trims valid paths and rejects unsafe open redirects', () => {
    expect(isSafeRedirect('/friends')).toBe(true);
    expect(sanitizeRedirect('  /friends?tab=groups  ')).toBe('/friends?tab=groups');
    expect(sanitizeRedirect('//evil.example/path', '/')).toBe('/');
    expect(sanitizeRedirect('/javascript:alert(1)', '/login')).toBe('/login');
    expect(sanitizeRedirect(null)).toBe('/');
  });

  it('OfflineOutboxModal reads snake_case payload fields accurately', async () => {
    mocks.getAllOperations.mockResolvedValue([
      {
        id: 'op-1',
        type: 'create_expense',
        idempotencyKey: 'key-1234567890abcdef',
        state: 'pending',
        retryCount: 0,
        createdAt: Date.now(),
        payload: {
          creator_id: 'user-abc',
          title: 'Airport Taxi',
          amount_paise: 85000,
          expense_date: '2026-12-07',
          split_method: 'equal',
        },
      },
    ]);

    render(
      <MemoryRouter>
        <OfflineOutboxModal
          open
          isOnline={false}
          onClose={() => {}}
          onSyncNow={async () => {}}
          onQueueUpdated={async () => {}}
        />
      </MemoryRouter>
    );

    await waitFor(() => {
      expect(screen.getByText('Airport Taxi')).toBeTruthy();
    });
    expect(screen.getByText('₹850.00')).toBeTruthy();
    expect(screen.getByText('2026-12-07 · equal')).toBeTruthy();
  });
});
