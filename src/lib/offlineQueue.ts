import { openDB, type IDBPDatabase } from 'idb';
import type { OutboxOperation, OutboxOperationType, OutboxState } from '../types';
import { toSafeErrorMessage } from './errorMessages';
import { invalidateLedgerCaches } from './pageCache';

const DB_NAME = 'fall-split-outbox';
const DB_VERSION = 1;
const STORE_NAME = 'operations';
const SCHEMA_VERSION = 1;

interface DBSchema {
  [STORE_NAME]: {
    key: string;
    value: OutboxOperation;
    indexes: { 'by-state': OutboxState; 'by-created': number };
  };
}

async function getDB(): Promise<IDBPDatabase<DBSchema>> {
  return openDB<DBSchema>(DB_NAME, DB_VERSION, {
    upgrade(db) {
      const store = db.createObjectStore(STORE_NAME, { keyPath: 'id' });
      store.createIndex('by-state', 'state');
      store.createIndex('by-created', 'createdAt');
    },
  });
}

export interface QueueInput {
  type: OutboxOperationType;
  payload: unknown;
  idempotencyKey: string;
}

export interface SyncFailure {
  id: string;
  idempotencyKey: string;
  message: string;
  conflict: boolean;
}

export interface SyncSummary {
  synced: number;
  failed: number;
  conflicts: number;
  errors: SyncFailure[];
}

export const QUEUE_WARNING_THRESHOLD = 100;
export const MAX_RETRY_COUNT = 5;
export const SYNCED_RETENTION_MS = 24 * 60 * 60 * 1000; // 24 hours

function dispatchQueueChanged(): void {
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('fs:offline-queue-changed'));
  }
}

export interface QueueWarningState {
  isApproachingLimit: boolean;
  count: number;
  threshold: number;
  message: string | null;
}

export async function checkQueueWarning(userId: string): Promise<QueueWarningState> {
  if (!userId) {
    return {
      isApproachingLimit: false,
      count: 0,
      threshold: QUEUE_WARNING_THRESHOLD,
      message: null,
    };
  }
  const pending = await getPendingOperations(userId);
  const count = pending.length;
  const isApproachingLimit = count >= QUEUE_WARNING_THRESHOLD;
  return {
    isApproachingLimit,
    count,
    threshold: QUEUE_WARNING_THRESHOLD,
    message: isApproachingLimit
      ? `You have ${count} queued offline operations. Please reconnect to sync before adding more, to prevent local storage constraints.`
      : null,
  };
}

export const BASE_RETRY_DELAY_MS = 1000;
export const MAX_RETRY_DELAY_MS = 30000;

export function calculateRetryDelay(
  retryCount: number,
  randomFn: () => number = Math.random
): number {
  if (!Number.isFinite(retryCount) || retryCount <= 0) return BASE_RETRY_DELAY_MS;
  const boundedCount = Math.min(Math.floor(retryCount), 10);
  const exponential = Math.min(MAX_RETRY_DELAY_MS, BASE_RETRY_DELAY_MS * Math.pow(2, boundedCount));
  let rand: number;
  try {
    const r = randomFn();
    rand = Number.isFinite(r) ? Math.min(Math.max(r, 0), 1) : 0;
  } catch {
    rand = 0;
  }
  const jitter = Math.floor(rand * (exponential * 0.2));
  return Math.max(BASE_RETRY_DELAY_MS, Math.min(MAX_RETRY_DELAY_MS + 2000, exponential + jitter));
}

function getPayloadOwnerId(payload: unknown): string | null {
  if (typeof payload !== 'object' || payload === null) return null;
  if (!('creator_id' in payload) || typeof payload.creator_id !== 'string') return null;
  return payload.creator_id;
}

function getOperationOwnerId(operation: OutboxOperation): string | null {
  return getPayloadOwnerId(operation.payload);
}

export async function clearOperationsForUser(userId: string): Promise<void> {
  if (!userId) throw new Error('userId is required to clear offline operations');
  const db = await getDB();
  const tx = db.transaction(STORE_NAME, 'readwrite');
  const store = tx.objectStore(STORE_NAME);
  const operations = await store.getAll();
  const deletions = operations
    .filter((operation) => getOperationOwnerId(operation) === userId)
    .map((operation) => store.delete(operation.id));
  await Promise.all(deletions);
  await tx.done;
  dispatchQueueChanged();
}

export async function removeOperationsForExpense(
  expenseId: string,
  userId?: string
): Promise<void> {
  if (!expenseId) return;
  const db = await getDB();
  const tx = db.transaction(STORE_NAME, 'readwrite');
  const store = tx.objectStore(STORE_NAME);
  const operations = await store.getAll();
  const deletions = operations
    .filter((op) => {
      if (userId && getOperationOwnerId(op) !== userId) return false;
      if (op.serverId === expenseId) return true;
      if (
        typeof op.payload === 'object' &&
        op.payload !== null &&
        'id' in op.payload &&
        (op.payload as { id: unknown }).id === expenseId
      ) {
        return true;
      }
      return false;
    })
    .map((op) => store.delete(op.id));
  await Promise.all(deletions);
  await tx.done;
  dispatchQueueChanged();
}

export async function getOperationByIdempotencyKey(
  idempotencyKey: string,
  userId: string
): Promise<OutboxOperation | null> {
  const db = await getDB();
  const operations = await db.getAll(STORE_NAME);
  return (
    operations.find(
      (op) => op.idempotencyKey === idempotencyKey && getOperationOwnerId(op) === userId
    ) ?? null
  );
}

export async function queueOfflineOperation(input: QueueInput): Promise<OutboxOperation> {
  const idempotencyKey = input.idempotencyKey.trim();
  if (!idempotencyKey) {
    throw new Error('idempotencyKey is required');
  }
  if (
    input.type === 'create_expense' &&
    (typeof input.payload !== 'object' ||
      input.payload === null ||
      !('idempotency_key' in input.payload) ||
      input.payload.idempotency_key !== idempotencyKey)
  ) {
    throw new Error('Expense payload idempotency_key must match the queued operation key');
  }
  const ownerId = getPayloadOwnerId(input.payload);
  if (!ownerId) throw new Error('Offline operation payload must identify its creator');

  const db = await getDB();
  const op: OutboxOperation = {
    id: crypto.randomUUID(),
    idempotencyKey,
    type: input.type,
    schemaVersion: SCHEMA_VERSION,
    payload: input.payload,
    state: 'pending',
    createdAt: Date.now(),
    updatedAt: Date.now(),
    retryCount: 0,
  };

  // Keep lookup and insert in one readwrite transaction. IndexedDB serializes
  // readwrite transactions for this store across tabs, preventing concurrent
  // submissions from creating duplicate local operations.
  const tx = db.transaction(STORE_NAME, 'readwrite');
  const store = tx.objectStore(STORE_NAME);
  const existing = (await store.getAll()).find(
    (operation) =>
      operation.idempotencyKey === idempotencyKey && getOperationOwnerId(operation) === ownerId
  );
  if (existing) {
    await tx.done;
    if (
      existing.type !== input.type ||
      JSON.stringify(existing.payload) !== JSON.stringify(input.payload)
    ) {
      throw new Error('idempotencyKey is already queued for a different operation');
    }
    return existing;
  }

  await store.add(op);
  await tx.done;
  dispatchQueueChanged();
  if (
    typeof navigator !== 'undefined' &&
    'serviceWorker' in navigator &&
    navigator.serviceWorker?.ready
  ) {
    void navigator.serviceWorker.ready
      .then((reg) => {
        const syncReg = reg as ServiceWorkerRegistration & {
          sync?: { register: (tag: string) => Promise<void> };
        };
        return syncReg.sync?.register(SYNC_LOCK_NAME);
      })
      .catch(() => {});
  }
  return op;
}

export async function getPendingOperations(userId: string): Promise<OutboxOperation[]> {
  if (!userId) throw new Error('userId is required to read offline operations');
  const db = await getDB();
  const tx = db.transaction(STORE_NAME, 'readwrite');
  const store = tx.objectStore(STORE_NAME);
  const stateIndex = store.index('by-state');
  const [syncingOps, pendingOps, failedOps] = await Promise.all([
    stateIndex.getAll('syncing'),
    stateIndex.getAll('pending'),
    stateIndex.getAll('failed'),
  ]);
  const recoverable: OutboxOperation[] = [];

  for (const operation of syncingOps) {
    if (getOperationOwnerId(operation) !== userId) continue;
    operation.state = 'pending';
    operation.lastError = 'Recovered an interrupted synchronization; safe retry requested.';
    operation.updatedAt = Date.now();
    await store.put(operation);
    recoverable.push(operation);
  }

  for (const operation of pendingOps) {
    if (getOperationOwnerId(operation) === userId) {
      recoverable.push(operation);
    }
  }

  for (const operation of failedOps) {
    if (getOperationOwnerId(operation) === userId) {
      recoverable.push(operation);
    }
  }

  await tx.done;
  return recoverable.sort((a, b) => a.createdAt - b.createdAt);
}

export async function updateOperationState(
  id: string,
  state: OutboxState,
  updates?: Partial<
    Pick<OutboxOperation, 'serverId' | 'lastError' | 'retryCount' | 'nextRetryAt' | 'conflictInfo'>
  >
): Promise<void> {
  const db = await getDB();
  const op = await db.get(STORE_NAME, id);
  if (!op) return;

  const next: OutboxOperation = {
    ...op,
    ...updates,
    state,
    updatedAt: Date.now(),
  };

  if (state === 'synced') {
    next.lastError = undefined;
    next.nextRetryAt = undefined;
    next.conflictInfo = undefined;
  } else if (state === 'syncing') {
    next.lastError = undefined;
  }

  await db.put(STORE_NAME, next);
  dispatchQueueChanged();
}

export async function deleteOperation(id: string): Promise<void> {
  if (!id) return;
  const db = await getDB();
  await db.delete(STORE_NAME, id);
  dispatchQueueChanged();
}

export async function retryOperation(id: string): Promise<void> {
  if (!id) return;
  const db = await getDB();
  const op = await db.get(STORE_NAME, id);
  if (!op) return;

  const next: OutboxOperation = {
    ...op,
    state: 'pending',
    retryCount: 0,
    lastError: undefined,
    nextRetryAt: undefined,
    conflictInfo: undefined,
    updatedAt: Date.now(),
  };

  await db.put(STORE_NAME, next);
  dispatchQueueChanged();
}

export async function getOutboxSummaryForUser(userId: string): Promise<{
  pending: number;
  failed: number;
  conflicts: number;
  nextRetryDelayMs: number | null;
}> {
  if (!userId) return { pending: 0, failed: 0, conflicts: 0, nextRetryDelayMs: null };
  const db = await getDB();
  const tx = db.transaction(STORE_NAME, 'readonly');
  const stateIndex = tx.objectStore(STORE_NAME).index('by-state');
  const [pendingOps, syncingOps, failedOps, conflictOps] = await Promise.all([
    stateIndex.getAll('pending'),
    stateIndex.getAll('syncing'),
    stateIndex.getAll('failed'),
    stateIndex.getAll('conflict'),
  ]);

  let pending = 0;
  for (const op of pendingOps) {
    if (getOperationOwnerId(op) === userId) pending++;
  }
  for (const op of syncingOps) {
    if (getOperationOwnerId(op) === userId) pending++;
  }

  let failed = 0;
  let earliestRetryAt: number | null = null;
  for (const op of failedOps) {
    if (getOperationOwnerId(op) !== userId) continue;
    failed++;
    const retryAt = op.nextRetryAt ?? Date.now() + calculateRetryDelay(op.retryCount);
    if (earliestRetryAt === null || retryAt < earliestRetryAt) {
      earliestRetryAt = retryAt;
    }
  }

  let conflicts = 0;
  for (const op of conflictOps) {
    if (getOperationOwnerId(op) === userId) conflicts++;
  }

  const nextRetryDelayMs =
    earliestRetryAt === null ? null : Math.max(0, earliestRetryAt - Date.now());
  return { pending, failed, conflicts, nextRetryDelayMs };
}

/** Returns true if any non-synced operations exist in the local outbox. */
export async function hasOutboxOperations(): Promise<boolean> {
  const db = await getDB();
  const tx = db.transaction(STORE_NAME, 'readonly');
  const stateIndex = tx.objectStore(STORE_NAME).index('by-state');
  const counts = await Promise.all([
    stateIndex.count('pending'),
    stateIndex.count('syncing'),
    stateIndex.count('failed'),
    stateIndex.count('conflict'),
  ]);
  return counts.some((count) => count > 0);
}

async function pruneSyncedOperationsWithDB(
  db: IDBPDatabase<DBSchema>,
  maxAgeMs: number = SYNCED_RETENTION_MS
): Promise<number> {
  const tx = db.transaction(STORE_NAME, 'readwrite');
  const store = tx.objectStore(STORE_NAME);
  const syncedOps = await store.index('by-state').getAll('synced');
  const now = Date.now();
  const deletions: Promise<void>[] = [];
  for (const op of syncedOps) {
    if (now - op.updatedAt >= maxAgeMs) {
      deletions.push(store.delete(op.id));
    }
  }
  await Promise.all(deletions);
  await tx.done;
  return deletions.length;
}

/** Deletes synced operations older than `maxAgeMs` so historical PII does not linger in IndexedDB. */
export async function pruneSyncedOperations(
  maxAgeMs: number = SYNCED_RETENTION_MS
): Promise<number> {
  const db = await getDB();
  return pruneSyncedOperationsWithDB(db, maxAgeMs);
}

export async function markOperationSynced(id: string, serverId: string): Promise<void> {
  await updateOperationState(id, 'synced', { serverId });
}

export async function getAllOperations(): Promise<OutboxOperation[]> {
  const db = await getDB();
  return db.getAll(STORE_NAME);
}

interface CreateExpensePayload {
  title: string;
  amount_paise: number;
  currency: string;
  split_method: string;
  group_id: string | null;
  creator_id: string;
  expense_date: string;
  category: string | null;
  notes: string | null;
  idempotency_key: string;
  payers: { userId: string; amountPaise: number }[];
  shares: {
    userId: string;
    amountPaise: number;
    percentage?: number | null;
    shareWeight?: number | null;
  }[];
  items?: {
    name: string;
    quantity: number;
    unit_price_paise: number;
    total_paise: number;
    item_type?: string;
    sort_order: number;
    allocations: { userId: string; amountPaise: number }[];
  }[];
}

interface OperationResult {
  success: boolean;
  serverId?: string;
  conflict?: boolean;
  conflictInfo?: unknown;
  error?: string;
}

function isValidCreateExpensePayload(payload: unknown): payload is CreateExpensePayload {
  if (typeof payload !== 'object' || payload === null) return false;
  const candidate = payload as Partial<CreateExpensePayload>;
  if (
    typeof candidate.amount_paise !== 'number' ||
    !Number.isInteger(candidate.amount_paise) ||
    candidate.amount_paise <= 0
  ) {
    return false;
  }
  if (!Array.isArray(candidate.payers) || candidate.payers.length === 0) {
    return false;
  }
  if (!Array.isArray(candidate.shares) || candidate.shares.length === 0) {
    return false;
  }
  const validPayers = candidate.payers.every(
    (payer) =>
      typeof payer === 'object' &&
      payer !== null &&
      typeof payer.userId === 'string' &&
      payer.userId.length > 0 &&
      typeof payer.amountPaise === 'number' &&
      Number.isInteger(payer.amountPaise) &&
      payer.amountPaise > 0
  );
  if (!validPayers) return false;

  const validShares = candidate.shares.every(
    (share) =>
      typeof share === 'object' &&
      share !== null &&
      typeof share.userId === 'string' &&
      share.userId.length > 0 &&
      typeof share.amountPaise === 'number' &&
      Number.isInteger(share.amountPaise) &&
      share.amountPaise >= 0
  );
  return validShares;
}

async function syncOperation(
  op: OutboxOperation,
  supabaseClient: import('@supabase/supabase-js').SupabaseClient,
  authenticatedUserId: string
): Promise<OperationResult> {
  if (op.type !== 'create_expense') {
    return { success: false, error: `Unknown operation type: ${op.type}` };
  }

  const rawPayload = op.payload as Partial<CreateExpensePayload> | null;
  if (!rawPayload || rawPayload.creator_id !== authenticatedUserId) {
    return {
      success: false,
      conflict: true,
      conflictInfo: {
        reason: 'Queued operation belongs to a different authenticated user',
        queuedUserId: rawPayload?.creator_id ?? null,
        currentUserId: authenticatedUserId,
      },
    };
  }

  if (!isValidCreateExpensePayload(op.payload)) {
    return {
      success: false,
      conflict: true,
      conflictInfo: {
        reason:
          'Queued expense payload is invalid (requires positive integer amount_paise and non-empty payers/shares)',
      },
    };
  }

  const payload = op.payload;

  const expensePayload = {
    p_expense: {
      title: payload.title,
      amount_paise: payload.amount_paise,
      currency: payload.currency,
      split_method: payload.split_method,
      group_id: payload.group_id,
      creator_id: payload.creator_id,
      expense_date: payload.expense_date,
      category: payload.category,
      notes: payload.notes,
      idempotency_key: op.idempotencyKey,
    },
    p_payers: payload.payers,
    p_shares: payload.shares,
  };
  let response;
  if (payload.split_method === 'itemized') {
    const itemizedItems = payload.items;
    if (!Array.isArray(itemizedItems) || itemizedItems.length === 0) {
      return {
        success: false,
        conflict: true,
        conflictInfo: {
          reason: 'Queued itemized expense is missing line items and cannot be synchronized safely',
        },
      };
    }
    response = await supabaseClient.rpc('create_itemized_expense_with_records', {
      ...expensePayload,
      p_items: itemizedItems,
    });
  } else {
    response = await supabaseClient.rpc('create_expense_with_records', expensePayload);
  }

  const { data: expenseId, error } = response;
  if (error) {
    const errorMsg = error.message || '';
    const isPermanent =
      (error as { code?: string }).code === '42501' ||
      (error as { code?: string }).code === '22023' ||
      (error as { code?: string }).code === '23505' ||
      (error as { code?: string }).code === '23503' ||
      (error as { code?: string }).code === '23514' ||
      (error as { code?: string }).code === 'P0001' ||
      /not a member|membership has ended|idempotency key was already used for different details|must be between|Payer contributions must|Shares must|Participant shares must|Active authenticated account required|Group does not exist/i.test(
        errorMsg
      );
    const safeMessage = toSafeErrorMessage(
      error,
      'Could not sync expense. Please review and try again.'
    );
    if (isPermanent) {
      return {
        success: false,
        conflict: true,
        conflictInfo: { reason: safeMessage },
      };
    }
    return { success: false, error: safeMessage };
  }
  if (typeof expenseId !== 'string' || !expenseId) {
    return { success: false, error: 'Expense synchronization returned no verified server ID' };
  }

  return { success: true, serverId: expenseId };
}

let isSyncInProgress = false;

export interface SyncOptions {
  /** When true, skips failed items whose exponential backoff `nextRetryAt` has not elapsed. */
  respectBackoff?: boolean;
}

const SYNC_INTER_ITEM_DELAY_MS = 75;

const SYNC_LOCK_NAME = 'fall-split-outbox-sync';

async function runSyncLoop(
  supabaseClient: import('@supabase/supabase-js').SupabaseClient,
  options: SyncOptions
): Promise<SyncSummary> {
  const summary: SyncSummary = { synced: 0, failed: 0, conflicts: 0, errors: [] };
  const db = await getDB();
  await pruneSyncedOperationsWithDB(db);

  const countTx = db.transaction(STORE_NAME, 'readonly');
  const stateIndex = countTx.objectStore(STORE_NAME).index('by-state');
  const activeCounts = await Promise.all([
    stateIndex.count('pending'),
    stateIndex.count('syncing'),
    stateIndex.count('failed'),
  ]);
  await countTx.done;
  if (activeCounts.every((count) => count === 0)) {
    return summary;
  }

  const {
    data: { user },
    error: authError,
  } = await supabaseClient.auth.getUser();
  if (authError || !user) return summary;
  const pending = await getPendingOperations(user.id);

  let processedCount = 0;
  for (const op of pending) {
    if (
      options.respectBackoff &&
      op.state === 'failed' &&
      typeof op.nextRetryAt === 'number' &&
      op.nextRetryAt > Date.now()
    ) {
      continue;
    }

    const currentOp = await db.get(STORE_NAME, op.id);
    if (!currentOp || currentOp.state === 'synced' || currentOp.state === 'conflict') {
      continue;
    }

    if (processedCount > 0 && pending.length > 1) {
      await new Promise((resolve) => setTimeout(resolve, SYNC_INTER_ITEM_DELAY_MS));
    }
    processedCount++;

    await updateOperationState(op.id, 'syncing');
    try {
      const result = await syncOperation(op, supabaseClient, user.id);
      if (result.success && result.serverId) {
        await markOperationSynced(op.id, result.serverId);
        summary.synced++;
      } else if (result.conflict) {
        const message =
          typeof result.conflictInfo === 'object' &&
          result.conflictInfo !== null &&
          'reason' in result.conflictInfo
            ? String(result.conflictInfo.reason)
            : 'Queued operation conflicts with current account or server state';
        await updateOperationState(op.id, 'conflict', {
          conflictInfo: result.conflictInfo,
          lastError: message,
        });
        summary.conflicts++;
        summary.errors.push({
          id: op.id,
          idempotencyKey: op.idempotencyKey,
          message,
          conflict: true,
        });
      } else {
        const nextRetryCount = op.retryCount + 1;
        const message = result.error ?? 'Could not sync expense. Please try again.';
        if (nextRetryCount >= MAX_RETRY_COUNT) {
          await updateOperationState(op.id, 'conflict', {
            lastError: message,
            retryCount: nextRetryCount,
            nextRetryAt: undefined,
            conflictInfo: { reason: message, exhaustedRetries: true },
          });
          summary.conflicts++;
          summary.errors.push({
            id: op.id,
            idempotencyKey: op.idempotencyKey,
            message,
            conflict: true,
          });
        } else {
          await updateOperationState(op.id, 'failed', {
            lastError: message,
            retryCount: nextRetryCount,
            nextRetryAt: Date.now() + calculateRetryDelay(nextRetryCount),
          });
          summary.failed++;
          summary.errors.push({
            id: op.id,
            idempotencyKey: op.idempotencyKey,
            message,
            conflict: false,
          });
        }
      }
    } catch (err) {
      const nextRetryCount = op.retryCount + 1;
      const message = toSafeErrorMessage(
        err,
        'Could not sync expense right now. Please try again.'
      );
      if (nextRetryCount >= MAX_RETRY_COUNT) {
        await updateOperationState(op.id, 'conflict', {
          lastError: message,
          retryCount: nextRetryCount,
          nextRetryAt: undefined,
          conflictInfo: { reason: message, exhaustedRetries: true },
        });
        summary.conflicts++;
        summary.errors.push({
          id: op.id,
          idempotencyKey: op.idempotencyKey,
          message,
          conflict: true,
        });
      } else {
        await updateOperationState(op.id, 'failed', {
          lastError: message,
          retryCount: nextRetryCount,
          nextRetryAt: Date.now() + calculateRetryDelay(nextRetryCount),
        });
        summary.failed++;
        summary.errors.push({
          id: op.id,
          idempotencyKey: op.idempotencyKey,
          message,
          conflict: false,
        });
      }
    }
  }

  if (summary.synced > 0) {
    invalidateLedgerCaches(user.id);
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('fs:offline-queue-synced', { detail: summary }));
      window.dispatchEvent(new CustomEvent('fs:ledger-updated'));
    }
  }

  return summary;
}

let pendingResyncRequested = false;

export async function syncPendingOperations(
  supabaseClient: import('@supabase/supabase-js').SupabaseClient,
  options: SyncOptions = {}
): Promise<SyncSummary> {
  const emptySummary: SyncSummary = { synced: 0, failed: 0, conflicts: 0, errors: [] };
  if (isSyncInProgress) {
    pendingResyncRequested = true;
    return emptySummary;
  }

  const execute = async (): Promise<SyncSummary> => {
    if (isSyncInProgress) {
      pendingResyncRequested = true;
      return emptySummary;
    }
    isSyncInProgress = true;
    try {
      let aggregated = await runSyncLoop(supabaseClient, options);
      while (pendingResyncRequested) {
        pendingResyncRequested = false;
        const followUp = await runSyncLoop(supabaseClient, options);
        aggregated = {
          synced: aggregated.synced + followUp.synced,
          failed: followUp.failed,
          conflicts: aggregated.conflicts + followUp.conflicts,
          errors: followUp.errors,
        };
      }
      return aggregated;
    } finally {
      isSyncInProgress = false;
    }
  };

  if (
    typeof navigator !== 'undefined' &&
    navigator.locks &&
    typeof navigator.locks.request === 'function'
  ) {
    return navigator.locks.request(SYNC_LOCK_NAME, execute);
  }

  return execute();
}
