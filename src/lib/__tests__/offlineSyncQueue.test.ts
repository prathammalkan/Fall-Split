import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  clearAllOfflineMutations,
  clearOfflineMutationsForUser,
  computeOfflineBalanceDeltas,
  enqueueOfflineMutation,
  flushOfflineMutations,
  getCachedOfflineMutations,
  hydrateOfflineMutations,
  isOfflineNetworkError,
  removeOfflineMutation,
  retryFailedOfflineMutations,
} from '../offlineSyncQueue';

const mocks = vi.hoisted(() => ({
  dbRpc: vi.fn(),
  dbFrom: vi.fn(),
}));

vi.mock('../supabase', () => ({
  db: {
    rpc: mocks.dbRpc,
    from: mocks.dbFrom,
  },
}));

const USER_A = 'user-offline-a';
const USER_B = 'user-offline-b';

describe('offlineSyncQueue — local-first IndexedDB mutation engine', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    await clearAllOfflineMutations();
    Object.defineProperty(window.navigator, 'onLine', { value: true, configurable: true });
  });

  afterEach(async () => {
    await clearAllOfflineMutations();
  });

  it('queues mutations per user in chronological order and isolates across accounts', async () => {
    await enqueueOfflineMutation(USER_A, 'create_expense', {
      p_expense: {
        title: 'Offline Coffee',
        amount_paise: 30000,
        currency: 'INR',
        split_method: 'equal',
        group_id: null,
        creator_id: USER_A,
        expense_date: '2026-12-09',
        category: 'food',
        notes: null,
        idempotency_key: 'idem-1',
      },
      p_payers: [{ userId: USER_A, amountPaise: 30000 }],
      p_shares: [
        { userId: USER_A, amountPaise: 15000 },
        { userId: 'friend-1', amountPaise: 15000 },
      ],
    });
    await enqueueOfflineMutation(USER_B, 'delete_expense', { p_expense_id: 'exp-b' });

    expect(getCachedOfflineMutations(USER_A)).toHaveLength(1);
    expect(getCachedOfflineMutations(USER_B)).toHaveLength(1);

    await clearOfflineMutationsForUser(USER_A);
    expect(getCachedOfflineMutations(USER_A)).toHaveLength(0);
    expect(getCachedOfflineMutations(USER_B)).toHaveLength(1);

    const hydratedB = await hydrateOfflineMutations(USER_B);
    expect(hydratedB).toHaveLength(1);
    expect(hydratedB[0]?.kind).toBe('delete_expense');
  });

  it('computes exact integer-paise friend & group balance deltas locally on device', async () => {
    await enqueueOfflineMutation(USER_A, 'create_expense', {
      p_expense: {
        title: 'Road Trip',
        amount_paise: 100000,
        currency: 'INR',
        split_method: 'equal',
        group_id: 'group-1',
        creator_id: USER_A,
        expense_date: '2026-12-09',
        category: null,
        notes: null,
        idempotency_key: 'idem-trip',
      },
      p_payers: [{ userId: USER_A, amountPaise: 100000 }],
      p_shares: [
        { userId: USER_A, amountPaise: 50000 },
        { userId: 'friend-1', amountPaise: 50000 },
      ],
    });

    await enqueueOfflineMutation(USER_A, 'record_settlement', {
      p_other_user_id: 'friend-1',
      p_amount_paise: 20000,
      p_direction: 'received',
      p_group_id: 'group-1',
      p_idempotency_key: 'idem-settle',
    });

    const { friendDeltaById, groupDeltaById } = computeOfflineBalanceDeltas(
      USER_A,
      getCachedOfflineMutations(USER_A)
    );
    expect(friendDeltaById.get('friend-1')).toBe(30000);
    expect(groupDeltaById.get('group-1')).toBe(30000);
  });

  it('replays pending queue in FIFO order, preserves transient network failures, and flags permanent errors cleanly', async () => {
    await enqueueOfflineMutation(USER_A, 'delete_expense', { p_expense_id: 'exp-1' });
    const settleRecord = await enqueueOfflineMutation(USER_A, 'record_settlement', {
      p_other_user_id: 'friend-1',
      p_amount_paise: 10000,
      p_direction: 'paid',
      p_group_id: null,
      p_idempotency_key: 'idem-s1',
    });

    mocks.dbRpc.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    const netBlocked = await flushOfflineMutations(USER_A);
    expect(netBlocked.syncedCount).toBe(0);
    expect(netBlocked.remainingCount).toBe(2);

    mocks.dbRpc
      .mockResolvedValueOnce({ data: 'exp-1', error: null })
      .mockResolvedValueOnce({ data: null, error: { code: '40001', message: 'serialization' } });

    const partial = await flushOfflineMutations(USER_A);
    expect(partial.syncedCount).toBe(1);
    expect(partial.failedCount).toBe(1);
    expect(getCachedOfflineMutations(USER_A)[0]?.status).toBe('failed');

    mocks.dbRpc.mockResolvedValueOnce({ data: 's-1', error: null });
    const retried = await retryFailedOfflineMutations(USER_A);
    expect(retried.syncedCount).toBe(1);
    expect(retried.remainingCount).toBe(0);

    await removeOfflineMutation(USER_A, settleRecord.id);
    expect(isOfflineNetworkError(new Error('NetworkError when attempting to fetch resource'))).toBe(
      true
    );
    expect(isOfflineNetworkError({ code: '42501', message: 'permission denied' })).toBe(false);
  });
});
