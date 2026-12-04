import { IDBFactory } from 'fake-indexeddb';
import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { supabase } from '../lib/supabase';
import { queueOfflineOperation, updateOperationState } from '../lib/offlineQueue';
import { useOnlineStatus } from './useOnlineStatus';

describe('useOnlineStatus', () => {
  beforeEach(() => {
    Object.defineProperty(globalThis, 'indexedDB', {
      configurable: true,
      value: new IDBFactory(),
    });
  });

  it('surfaces background sync failures and makes them retryable', async () => {
    const wasOnline = navigator.onLine;
    Object.defineProperty(navigator, 'onLine', { configurable: true, value: true });
    await queueOfflineOperation({
      type: 'create_expense',
      idempotencyKey: 'background-sync-failure-key',
      payload: {
        title: 'Dinner',
        amount_paise: 500,
        currency: 'INR',
        split_method: 'equal',
        group_id: null,
        creator_id: 'user-1',
        expense_date: '2026-10-21',
        category: null,
        notes: null,
        idempotency_key: 'background-sync-failure-key',
        payers: [{ userId: 'user-1', amountPaise: 500 }],
        shares: [{ userId: 'user-1', amountPaise: 500 }],
      },
    });

    try {
      vi.mocked(supabase.auth.getUser).mockResolvedValue({
        data: { user: { id: 'user-1' } },
        error: null,
      } as never);
      vi.mocked(supabase.rpc).mockResolvedValue({
        data: null,
        error: { message: 'simulated raw Postgres error on table expenses' },
      } as never);
      const { result } = renderHook(() => useOnlineStatus());
      await waitFor(() =>
        expect(result.current.syncError).toContain('Expense sync needs attention')
      );
      expect(result.current.syncError).toContain('Could not sync expense.');
      expect(result.current.syncError).not.toContain('table expenses');
      expect(result.current.pendingCount).toBe(1);
      expect(result.current.conflictCount).toBe(0);
    } finally {
      vi.mocked(supabase.auth.getUser)
        .mockReset()
        .mockResolvedValue({ data: { user: null }, error: null } as never);
      vi.mocked(supabase.rpc)
        .mockReset()
        .mockResolvedValue({ data: null, error: null } as never);
      Object.defineProperty(navigator, 'onLine', { configurable: true, value: wasOnline });
    }
  });

  it('separates retryable pendingCount from conflictCount and updates lastSyncCount', async () => {
    const wasOnline = navigator.onLine;
    Object.defineProperty(navigator, 'onLine', { configurable: true, value: false });

    const op = await queueOfflineOperation({
      type: 'create_expense',
      idempotencyKey: 'conflict-separation-key',
      payload: {
        title: 'Conflict item',
        amount_paise: 1000,
        currency: 'INR',
        split_method: 'equal',
        group_id: null,
        creator_id: 'user-1',
        expense_date: '2026-10-21',
        category: null,
        notes: null,
        idempotency_key: 'conflict-separation-key',
        payers: [{ userId: 'user-1', amountPaise: 1000 }],
        shares: [{ userId: 'user-1', amountPaise: 1000 }],
      },
    });

    await updateOperationState(op.id, 'conflict', { lastError: 'Conflict' });

    try {
      vi.mocked(supabase.auth.getSession).mockResolvedValue({
        data: { session: { user: { id: 'user-1' } } },
        error: null,
      } as never);
      const { result } = renderHook(() => useOnlineStatus());
      await waitFor(() => expect(result.current.conflictCount).toBe(1));
      expect(result.current.pendingCount).toBe(0);
      expect(result.current.isOnline).toBe(false);

      // Now queue a syncable item while online and verify lastSyncCount updates while conflictCount stays 1
      await queueOfflineOperation({
        type: 'create_expense',
        idempotencyKey: 'syncable-online-key',
        payload: {
          title: 'Lunch',
          amount_paise: 500,
          currency: 'INR',
          split_method: 'equal',
          group_id: null,
          creator_id: 'user-1',
          expense_date: '2026-10-21',
          category: null,
          notes: null,
          idempotency_key: 'syncable-online-key',
          payers: [{ userId: 'user-1', amountPaise: 500 }],
          shares: [{ userId: 'user-1', amountPaise: 500 }],
        },
      });
      vi.mocked(supabase.auth.getUser).mockResolvedValue({
        data: { user: { id: 'user-1' } },
        error: null,
      } as never);
      vi.mocked(supabase.rpc).mockResolvedValue({
        data: 'synced-exp-1',
        error: null,
      } as never);

      await act(async () => {
        await result.current.retrySync();
      });
      await waitFor(() => expect(result.current.lastSyncCount).toBe(1));
      expect(result.current.pendingCount).toBe(0);
      expect(result.current.conflictCount).toBe(1);
    } finally {
      vi.mocked(supabase.auth.getSession)
        .mockReset()
        .mockResolvedValue({ data: { session: null }, error: null } as never);
      vi.mocked(supabase.auth.getUser)
        .mockReset()
        .mockResolvedValue({ data: { user: null }, error: null } as never);
      vi.mocked(supabase.rpc)
        .mockReset()
        .mockResolvedValue({ data: null, error: null } as never);
      Object.defineProperty(navigator, 'onLine', { configurable: true, value: wasOnline });
    }
  });
});
