import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  clearOperationsForUser,
  deleteOperation,
  removeOperationsForExpense,
  getAllOperations,
  getPendingOperations,
  getOutboxSummaryForUser,
  hasOutboxOperations,
  pruneSyncedOperations,
  queueOfflineOperation,
  retryOperation,
  syncPendingOperations,
  updateOperationState,
  checkQueueWarning,
  calculateRetryDelay,
  MAX_RETRY_COUNT,
  QUEUE_WARNING_THRESHOLD,
  SYNCED_RETENTION_MS,
} from './offlineQueue';

const payload = {
  title: 'Dinner',
  amount_paise: 5000,
  currency: 'INR',
  split_method: 'equal',
  group_id: null,
  creator_id: 'user-1',
  expense_date: '2026-10-21',
  category: 'Food',
  notes: null,
  idempotency_key: 'dinner-expense-key-1',
  payers: [{ userId: 'user-1', amountPaise: 5000 }],
  shares: [{ userId: 'user-1', amountPaise: 5000 }],
};

type ExpenseInput = Omit<typeof payload, 'payers' | 'shares'>;

type RpcArgs = {
  p_expense: ExpenseInput;
  p_payers: typeof payload.payers;
  p_shares: typeof payload.shares;
};

interface PersistedExpense {
  id: string;
  expense: RpcArgs['p_expense'];
  payers: RpcArgs['p_payers'];
  shares: RpcArgs['p_shares'];
}

function createClient(
  options: {
    userId?: string;
    failAt?: 'header' | 'payers' | 'shares';
    loseFirstResponse?: boolean;
    records?: Map<string, PersistedExpense>;
  } = {}
) {
  const records = options.records ?? new Map<string, PersistedExpense>();
  let requestCount = 0;
  const rpc = vi.fn(async (_name: string, args: RpcArgs) => {
    requestCount++;
    const idempotencyKey = args.p_expense.idempotency_key;
    if (options.failAt === 'header')
      return { data: null, error: { message: 'expense header write failed' } };
    if (options.failAt === 'payers')
      return { data: null, error: { message: 'payer contribution write failed' } };
    if (options.failAt === 'shares')
      return { data: null, error: { message: 'participant share write failed' } };

    let saved = records.get(idempotencyKey);
    if (saved && JSON.stringify(saved.expense) !== JSON.stringify(args.p_expense)) {
      return { data: null, error: { message: 'idempotency key payload mismatch' } };
    }
    if (!saved) {
      saved = {
        id: 'expense-123',
        expense: args.p_expense,
        payers: [],
        shares: [],
      };
      records.set(idempotencyKey, saved);
    }

    const payerTotal = args.p_payers.reduce((sum, payer) => sum + payer.amountPaise, 0);
    const shareTotal = args.p_shares.reduce((sum, share) => sum + share.amountPaise, 0);
    if (payerTotal !== args.p_expense.amount_paise || shareTotal !== args.p_expense.amount_paise) {
      return { data: null, error: { message: 'financial totals do not reconcile' } };
    }

    saved.payers = args.p_payers;
    saved.shares = args.p_shares;
    if (options.loseFirstResponse && requestCount === 1) {
      return { data: null, error: { message: 'response lost after transaction committed' } };
    }
    return { data: saved.id, error: null };
  });
  const from = vi.fn(() => ({
    select: vi.fn().mockReturnThis(),
    eq: vi.fn().mockReturnThis(),
    is: vi.fn().mockReturnThis(),
    maybeSingle: vi.fn().mockResolvedValue({ data: { user_id: 'user-1' }, error: null }),
  }));
  const client = {
    auth: {
      getUser: vi.fn().mockResolvedValue({
        data: { user: options.userId === null ? null : { id: options.userId ?? 'user-1' } },
        error: null,
      }),
    },
    from,
    rpc,
  } as unknown as Parameters<typeof syncPendingOperations>[0];
  return { client, records, rpc };
}

async function queuePayload(key = 'dinner-sync-key-1', item = payload) {
  return queueOfflineOperation({
    type: 'create_expense',
    payload: { ...item, idempotency_key: key },
    idempotencyKey: key,
  });
}

describe('offlineQueue', () => {
  beforeEach(() => {
    Object.defineProperty(globalThis, 'indexedDB', { configurable: true, value: new IDBFactory() });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('deduplicates identical queued operations by idempotency key', async () => {
    const first = await queuePayload('groceries-dedupe-key-1', {
      ...payload,
      title: 'Groceries',
      idempotency_key: 'groceries-dedupe-key-1',
    });
    const second = await queuePayload('groceries-dedupe-key-1', {
      ...payload,
      title: 'Groceries',
      idempotency_key: 'groceries-dedupe-key-1',
    });

    expect(second.id).toBe(first.id);
    expect(await getAllOperations()).toHaveLength(1);
  });

  it('deduplicates concurrent submissions by idempotency key', async () => {
    const concurrentPayload = {
      ...payload,
      title: 'Concurrent dinner',
      idempotency_key: 'concurrent-dinner-key',
    };
    const [first, second] = await Promise.all([
      queuePayload('concurrent-dinner-key', concurrentPayload),
      queuePayload('concurrent-dinner-key', concurrentPayload),
    ]);

    expect(second.id).toBe(first.id);
    expect(await getAllOperations()).toHaveLength(1);
  });

  it('rejects reusing a queued key for a different payload', async () => {
    await queuePayload('reused-idempotency-key-1');
    await expect(
      queuePayload('reused-idempotency-key-1', { ...payload, title: 'Different expense' })
    ).rejects.toThrow('already queued for a different operation');
  });

  it('requires a non-empty idempotency key', async () => {
    await expect(
      queueOfflineOperation({
        type: 'create_expense',
        payload: { title: 'Nope' },
        idempotencyKey: '   ',
      })
    ).rejects.toThrow('idempotencyKey is required');
  });

  it.each([
    ['expense header', 'header'],
    ['payer contribution', 'payers'],
    ['participant share', 'shares'],
  ] as const)('keeps a failed %s write visible and retryable', async (_record, failAt) => {
    await queuePayload(`failure-${failAt}-idempotency-key`);
    const { client, records } = createClient({ failAt });

    const result = await syncPendingOperations(client);
    const [operation] = await getAllOperations();

    expect(result.synced).toBe(0);
    expect(result.failed).toBe(1);
    expect(operation?.state).toBe('failed');
    expect(operation?.lastError).toBe('Could not sync expense. Please review and try again.');
    expect(operation?.retryCount).toBe(1);
    expect(records.size).toBe(0);
  });

  it('repairs a partial authoritative expense and verifies payer/share conservation before syncing', async () => {
    const key = 'partial-expense-idempotency-key';
    await queuePayload(key);
    const records = new Map<string, PersistedExpense>([
      [
        key,
        {
          id: 'existing-expense',
          expense: {
            title: payload.title,
            amount_paise: payload.amount_paise,
            currency: payload.currency,
            split_method: payload.split_method,
            group_id: payload.group_id,
            creator_id: payload.creator_id,
            expense_date: payload.expense_date,
            category: payload.category,
            notes: payload.notes,
            idempotency_key: key,
          },
          payers: [],
          shares: [],
        },
      ],
    ]);
    const { client } = createClient({ records });

    const result = await syncPendingOperations(client);
    const saved = records.get(key);

    expect(result).toMatchObject({ synced: 1, failed: 0, conflicts: 0 });
    expect(saved?.id).toBe('existing-expense');
    expect(saved?.payers).toEqual(payload.payers);
    expect(saved?.shares).toEqual(payload.shares);
    expect(saved?.payers.reduce((sum, payer) => sum + payer.amountPaise, 0)).toBe(
      payload.amount_paise
    );
    expect(saved?.shares.reduce((sum, share) => sum + share.amountPaise, 0)).toBe(
      payload.amount_paise
    );
    expect((await getAllOperations())[0]?.state).toBe('synced');
  });

  it('preserves exact totals across multiple payers and participants', async () => {
    const key = 'multi-party-conservation-key';
    const multiPartyPayload = {
      ...payload,
      amount_paise: 1000,
      idempotency_key: key,
      payers: [
        { userId: 'user-1', amountPaise: 400 },
        { userId: 'user-2', amountPaise: 600 },
      ],
      shares: [
        { userId: 'user-1', amountPaise: 333 },
        { userId: 'user-2', amountPaise: 667 },
      ],
    };
    await queuePayload(key, multiPartyPayload);
    const { client, records } = createClient();

    const result = await syncPendingOperations(client);
    const saved = records.get(key);

    expect(result.synced).toBe(1);
    expect(saved?.payers.reduce((sum, payer) => sum + payer.amountPaise, 0)).toBe(1000);
    expect(saved?.shares.reduce((sum, share) => sum + share.amountPaise, 0)).toBe(1000);
  });

  it('retries a committed operation after a lost response without creating a second expense', async () => {
    const key = 'lost-response-idempotency-key';
    await queuePayload(key);
    const { client, records, rpc } = createClient({ loseFirstResponse: true });

    const first = await syncPendingOperations(client);
    expect(first.failed).toBe(1);
    expect((await getAllOperations())[0]?.state).toBe('failed');

    const second = await syncPendingOperations(client);
    expect(second.synced).toBe(1);
    expect(records.size).toBe(1);
    expect(rpc).toHaveBeenCalledTimes(2);
    expect((await getAllOperations())[0]?.serverId).toBe('expense-123');
  });

  it('recovers interrupted syncing operations after a restart', async () => {
    const operation = await queuePayload('restart-recovery-idempotency-key');
    await updateOperationState(operation.id, 'syncing');

    const pending = await getPendingOperations('user-1');
    expect(pending).toHaveLength(1);
    expect(pending[0]?.state).toBe('pending');
    expect(pending[0]?.lastError).toContain('interrupted');
  });

  it('reuses one logical expense for repeated submissions with the same server key', async () => {
    const key = 'duplicate-submission-idempotency-key';
    await queuePayload(key);
    const { client, records, rpc } = createClient();

    const first = await syncPendingOperations(client);
    await queuePayload(key);
    const second = await syncPendingOperations(client);

    expect(first.synced).toBe(1);
    expect(second.synced).toBe(0);
    expect(records.size).toBe(1);
    expect(rpc).toHaveBeenCalledTimes(1);
  });

  it('does not sync operations belonging to another authenticated account', async () => {
    await queuePayload('account-isolation-idempotency-key');
    const { client } = createClient({ userId: 'user-2' });

    const result = await syncPendingOperations(client);
    const [operation] = await getAllOperations();

    expect(result.synced).toBe(0);
    expect(result.conflicts).toBe(0);
    expect(operation?.state).toBe('pending');
  });

  it('clears only the deleted account’s local offline operations', async () => {
    await queuePayload('user-one-offline-key');
    await queuePayload('user-two-offline-key', { ...payload, creator_id: 'user-2' });

    await clearOperationsForUser('user-1');

    const operations = await getAllOperations();
    expect(operations).toHaveLength(1);
    expect(operations[0]?.payload).toMatchObject({ creator_id: 'user-2' });
  });

  it('removes offline operations associated with a deleted expense', async () => {
    const op1 = await queuePayload('expense-key-1');
    const op2 = await queuePayload('expense-key-2');
    await updateOperationState(op1.id, 'synced', { serverId: 'server-expense-1' });

    // Remove server-expense-1
    await removeOperationsForExpense('server-expense-1', 'user-1');

    const remaining = await getAllOperations();
    expect(remaining).toHaveLength(1);
    expect(remaining[0]?.id).toBe(op2.id);
  });

  it('warns when queued operations reach threshold without dropping operations', async () => {
    // Under threshold
    const warningBefore = await checkQueueWarning('user-1');
    expect(warningBefore.isApproachingLimit).toBe(false);
    expect(warningBefore.threshold).toBe(QUEUE_WARNING_THRESHOLD);
    expect(warningBefore.message).toBeNull();

    // Queue up to threshold
    for (let i = 0; i < QUEUE_WARNING_THRESHOLD; i++) {
      await queuePayload(`threshold-key-${i}`);
    }

    const warningAfter = await checkQueueWarning('user-1');
    expect(warningAfter.isApproachingLimit).toBe(true);
    expect(warningAfter.count).toBe(QUEUE_WARNING_THRESHOLD);
    expect(warningAfter.message).toContain('queued offline operations');

    // Operations are preserved, not silently dropped
    const operations = await getAllOperations();
    expect(operations).toHaveLength(QUEUE_WARNING_THRESHOLD);
  });

  it('calculates bounded exponential retry delay with jitter schedule', () => {
    // Retry 0: base 1000ms
    expect(calculateRetryDelay(0)).toBe(1000);

    // Deterministic jitter test
    const fakeRandomZero = () => 0;
    const fakeRandomFull = () => 1;

    // Retry 1: 1000 * 2^1 = 2000ms (+ 0 to 400ms jitter)
    expect(calculateRetryDelay(1, fakeRandomZero)).toBe(2000);
    expect(calculateRetryDelay(1, fakeRandomFull)).toBe(2400);

    // Retry 2: 1000 * 2^2 = 4000ms (+ 0 to 800ms jitter)
    expect(calculateRetryDelay(2, fakeRandomZero)).toBe(4000);
    expect(calculateRetryDelay(2, fakeRandomFull)).toBe(4800);

    // Retry 10: bounded by MAX_RETRY_DELAY_MS (30000ms)
    expect(calculateRetryDelay(10, fakeRandomZero)).toBe(30000);
    expect(calculateRetryDelay(10, fakeRandomFull)).toBe(32000);

    // Negative, NaN, infinite, or extreme retry counts
    expect(calculateRetryDelay(-5)).toBe(1000);
    expect(calculateRetryDelay(NaN)).toBe(1000);
    expect(calculateRetryDelay(Infinity)).toBe(1000);
    expect(calculateRetryDelay(100, fakeRandomZero)).toBe(30000);
    expect(calculateRetryDelay(100, fakeRandomFull)).toBe(32000);

    // Out-of-bounds or throwing random generator
    expect(calculateRetryDelay(1, () => -0.5)).toBe(2000);
    expect(calculateRetryDelay(1, () => 2.5)).toBe(2400);
    expect(
      calculateRetryDelay(1, () => {
        throw new Error('random error');
      })
    ).toBe(2000);
  });

  it('marks permanent validation or authorization errors as conflict and halts retries', async () => {
    const key = 'permanent-auth-failure-key';
    await queuePayload(key);

    const client = {
      auth: {
        getUser: vi.fn().mockResolvedValue({
          data: { user: { id: 'user-1' } },
          error: null,
        }),
      },
      from: vi.fn(),
      rpc: vi.fn().mockResolvedValue({
        data: null,
        error: {
          code: '42501',
          message: 'Active authenticated account required',
        },
      }),
    } as unknown as Parameters<typeof syncPendingOperations>[0];

    const result = await syncPendingOperations(client);
    expect(result.conflicts).toBe(1);
    expect(result.failed).toBe(0);

    const [operation] = await getAllOperations();
    expect(operation?.state).toBe('conflict');
    expect(operation?.lastError).toBe('You do not have permission to perform this action.');

    // Conflicted operations must NOT be returned in subsequent pending operations
    const pending = await getPendingOperations('user-1');
    expect(pending).toHaveLength(0);
  });

  it('caps transient retries at MAX_RETRY_COUNT, sanitizes Postgres details, and supports retryOperation/deleteOperation', async () => {
    const op = await queuePayload('max-retry-cap-key');
    const listener = vi.fn();
    window.addEventListener('fs:offline-queue-changed', listener);

    const client = {
      auth: {
        getUser: vi.fn().mockResolvedValue({
          data: { user: { id: 'user-1' } },
          error: null,
        }),
      },
      from: vi.fn(),
      rpc: vi.fn().mockResolvedValue({
        data: null,
        error: {
          code: '22P02',
          message: 'invalid input syntax for type uuid in public.expenses',
        },
      }),
    } as unknown as Parameters<typeof syncPendingOperations>[0];

    for (let i = 1; i < MAX_RETRY_COUNT; i++) {
      const res = await syncPendingOperations(client);
      expect(res.failed).toBe(1);
      expect(res.conflicts).toBe(0);
    }

    const finalFail = await syncPendingOperations(client);
    expect(finalFail.conflicts).toBe(1);
    expect(finalFail.failed).toBe(0);

    const [conflicted] = await getAllOperations();
    expect(conflicted?.state).toBe('conflict');
    expect(conflicted?.retryCount).toBe(MAX_RETRY_COUNT);
    expect(conflicted?.lastError).not.toContain('public.expenses');
    expect(conflicted?.conflictInfo).toMatchObject({
      exhaustedRetries: true,
      reason: 'Could not sync expense. Please review and try again.',
    });

    // retryOperation resets state, retryCount, and clears conflictInfo/lastError
    await retryOperation(op.id);
    const [retried] = await getAllOperations();
    expect(retried?.state).toBe('pending');
    expect(retried?.retryCount).toBe(0);
    expect(retried?.lastError).toBeUndefined();
    expect(retried?.conflictInfo).toBeUndefined();

    // deleteOperation removes the operation and dispatches change event
    await deleteOperation(op.id);
    expect(await getAllOperations()).toHaveLength(0);
    expect(listener).toHaveBeenCalled();

    window.removeEventListener('fs:offline-queue-changed', listener);
  });

  it('safely serializes concurrent sync calls', async () => {
    const key = 'concurrent-sync-test-key';
    await queuePayload(key);
    const { client, rpc } = createClient();

    // Trigger two sync calls concurrently
    const [result1, result2] = await Promise.all([
      syncPendingOperations(client),
      syncPendingOperations(client),
    ]);

    expect(result1.synced + result2.synced).toBe(1);
    expect(rpc).toHaveBeenCalledTimes(1);
  });

  it('defers failed operations during backoff when respectBackoff is true, but allows immediate manual retry', async () => {
    const key = 'backoff-schedule-key';
    await queuePayload(key);
    const { client, rpc } = createClient({ loseFirstResponse: true });

    const first = await syncPendingOperations(client, { respectBackoff: true });
    expect(first.failed).toBe(1);
    const [opAfterFail] = await getAllOperations();
    expect(opAfterFail?.nextRetryAt).toBeGreaterThan(Date.now() - 5000);

    // Automatic retry before nextRetryAt skips the operation (0 RPC calls)
    const deferred = await syncPendingOperations(client, { respectBackoff: true });
    expect(deferred.synced).toBe(0);
    expect(deferred.failed).toBe(0);
    expect(rpc).toHaveBeenCalledTimes(1);

    // Manual retry (default respectBackoff=false) runs immediately and succeeds
    const manual = await syncPendingOperations(client);
    expect(manual.synced).toBe(1);
    expect(rpc).toHaveBeenCalledTimes(2);
  });

  it('prunes expired synced operations while retaining pending and recent synced entries', async () => {
    let now = 5_000_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);

    const oldSynced = await queuePayload('old-synced-key');
    await updateOperationState(oldSynced.id, 'synced', { serverId: 'srv-old' });

    now += SYNCED_RETENTION_MS;
    const recentSynced = await queuePayload('recent-synced-key');
    await updateOperationState(recentSynced.id, 'synced', { serverId: 'srv-recent' });
    const pendingOp = await queuePayload('still-pending-key');

    const pruned = await pruneSyncedOperations();
    expect(pruned).toBe(1);

    const remaining = await getAllOperations();
    expect(remaining.map((op) => op.id)).toEqual(
      expect.arrayContaining([recentSynced.id, pendingOp.id])
    );
    expect(remaining.find((op) => op.id === oldSynced.id)).toBeUndefined();
  });

  it('rejects malformed expense payloads before invoking RPC', async () => {
    await queuePayload('invalid-amount-key', {
      ...payload,
      amount_paise: 0,
    });
    await queuePayload('float-amount-key', {
      ...payload,
      amount_paise: 10.5,
    });
    await queuePayload('empty-payers-key', {
      ...payload,
      payers: [],
    });
    await queuePayload('empty-shares-key', {
      ...payload,
      shares: [],
    });

    const { client, rpc } = createClient();
    const result = await syncPendingOperations(client);

    expect(result.conflicts).toBe(4);
    expect(result.synced).toBe(0);
    expect(rpc).not.toHaveBeenCalled();
  });

  it('uses navigator.locks.request when available and avoids auth when outbox is empty', async () => {
    const { client } = createClient();
    expect(await hasOutboxOperations()).toBe(false);

    const requestMock = vi.fn(async (_name: string, callback: () => Promise<unknown>) =>
      callback()
    );
    Object.defineProperty(navigator, 'locks', {
      configurable: true,
      value: { request: requestMock },
    });

    try {
      const emptySummary = await syncPendingOperations(client);
      expect(emptySummary).toEqual({ synced: 0, failed: 0, conflicts: 0, errors: [] });
      expect(requestMock).toHaveBeenCalledWith('fall-split-outbox-sync', expect.any(Function));
      expect(client.auth.getUser).not.toHaveBeenCalled();

      await queuePayload('locked-sync-key');
      expect(await hasOutboxOperations()).toBe(true);

      const filledSummary = await syncPendingOperations(client);
      expect(filledSummary.synced).toBe(1);
      expect(client.auth.getUser).toHaveBeenCalledTimes(1);
    } finally {
      Object.defineProperty(navigator, 'locks', { configurable: true, value: undefined });
    }
  });

  it('summarizes pending, failed, and conflict counts per user without scanning synced rows', async () => {
    const opSynced = await queuePayload('summary-synced-key');
    await updateOperationState(opSynced.id, 'synced', { serverId: 'srv-1' });
    await queuePayload('summary-pending-key');
    const opFailed = await queuePayload('summary-failed-key');
    await updateOperationState(opFailed.id, 'failed', {
      retryCount: 1,
      nextRetryAt: Date.now() + 5000,
    });
    const opConflict = await queuePayload('summary-conflict-key');
    await updateOperationState(opConflict.id, 'conflict', { lastError: 'conflict' });
    await queuePayload('summary-other-user-key', { ...payload, creator_id: 'user-2' });

    const summary = await getOutboxSummaryForUser('user-1');
    expect(summary.pending).toBe(1);
    expect(summary.failed).toBe(1);
    expect(summary.conflicts).toBe(1);
    expect(summary.nextRetryDelayMs).toBeGreaterThanOrEqual(0);
    expect(await hasOutboxOperations()).toBe(true);
  });

  it('sends itemized payloads atomically and flags legacy incomplete items as conflict visibly', async () => {
    const userId = 'user-1';
    const idempotencyKey = 'itemized-operation-1';
    const expensePayload = {
      title: 'Shared meal',
      amount_paise: 100,
      currency: 'INR',
      split_method: 'itemized',
      group_id: null,
      creator_id: userId,
      expense_date: '2026-01-01',
      category: null,
      notes: null,
      payers: [{ userId, amountPaise: 100 }],
      shares: [{ userId, amountPaise: 100 }],
    };
    const item = {
      name: 'Meal',
      quantity: 1,
      unit_price_paise: 100,
      total_paise: 100,
      item_type: 'item' as const,
      sort_order: 0,
      allocations: [{ userId, amountPaise: 100 }],
    };

    await queueOfflineOperation({
      type: 'create_expense',
      idempotencyKey,
      payload: { ...expensePayload, idempotency_key: idempotencyKey, items: [item] },
    });
    await queueOfflineOperation({
      type: 'create_expense',
      idempotencyKey: 'legacy-itemized-operation',
      payload: { ...expensePayload, idempotency_key: 'legacy-itemized-operation' },
    });

    const rpc = vi.fn().mockResolvedValue({ data: 'expense-1', error: null });
    const client = {
      auth: { getUser: vi.fn().mockResolvedValue({ data: { user: { id: userId } }, error: null }) },
      rpc,
    } as unknown as Parameters<typeof syncPendingOperations>[0];

    const summary = await syncPendingOperations(client);
    const operations = await getAllOperations();

    expect(summary).toMatchObject({ synced: 1, failed: 0, conflicts: 1 });
    expect(summary.errors[0]?.message).toContain('missing line items');
    expect(rpc).toHaveBeenCalledTimes(1);
    expect(rpc).toHaveBeenCalledWith('create_itemized_expense_with_records', {
      p_expense: expect.objectContaining({ idempotency_key: idempotencyKey }),
      p_payers: expensePayload.payers,
      p_shares: expensePayload.shares,
      p_items: [item],
    });
    expect(operations.find((operation) => operation.idempotencyKey === idempotencyKey)?.state).toBe(
      'synced'
    );
    expect(
      operations.find((operation) => operation.idempotencyKey === 'legacy-itemized-operation')
        ?.state
    ).toBe('conflict');
  });
});
