import { getDeviceDb, type OfflineMutationRecord } from './deviceDb';
import { toSafeErrorMessage } from './errorMessages';
import { markLedgerCachesStale } from './pageCache';
import { db } from './supabase';

export interface QueuedCreateExpensePayload {
  p_expense: {
    title: string;
    amount_paise: number;
    currency: 'INR';
    split_method: string;
    group_id: string | null;
    creator_id: string;
    expense_date: string;
    category: string | null;
    notes: string | null;
    idempotency_key: string;
  };
  p_payers: Array<{ userId: string; amountPaise: number }>;
  p_shares: Array<{
    userId: string;
    amountPaise: number;
    percentage?: number;
    shareWeight?: number;
  }>;
}

export interface QueuedUpdateExpensePayload {
  p_expense_id: string;
  p_expected_updated_at: string;
  p_title: string;
  p_amount_paise: number;
  p_expense_date: string;
  p_notes: string | null;
  p_category: string | null;
  p_split_method: string;
  p_payers: Array<{ userId: string; amountPaise: number }>;
  p_shares: Array<{
    userId: string;
    amountPaise: number;
    percentage?: number;
    shareWeight?: number;
  }>;
}

export interface QueuedDeleteExpensePayload {
  p_expense_id: string;
}

export interface QueuedSettlementPayload {
  p_other_user_id: string;
  p_amount_paise: number;
  p_direction: 'paid' | 'received';
  p_group_id: string | null;
  p_idempotency_key: string;
}

export interface QueuedNotificationReadPayload {
  notificationId?: string;
  markAll?: boolean;
  readAt: string;
}

const QUEUE_STORAGE_PREFIX = 'fs_oq_';
const syncCacheByUser = new Map<string, OfflineMutationRecord[]>();
const activeFlushByUser = new Map<string, Promise<FlushOfflineResult>>();

export interface FlushOfflineResult {
  syncedCount: number;
  failedCount: number;
  remainingCount: number;
}

function readMirror(userId: string): OfflineMutationRecord[] {
  if (!userId) return [];
  const inMemory = syncCacheByUser.get(userId);
  if (inMemory) return inMemory;
  if (typeof window === 'undefined' || !window.localStorage) return [];
  try {
    const raw = window.localStorage.getItem(`${QUEUE_STORAGE_PREFIX}${userId}`);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    const rows = Array.isArray(parsed) ? (parsed as OfflineMutationRecord[]) : [];
    syncCacheByUser.set(userId, rows);
    return rows;
  } catch {
    return [];
  }
}

function writeMirror(userId: string, records: OfflineMutationRecord[]): void {
  if (!userId) return;
  const sorted = [...records].sort((a, b) => a.createdAt - b.createdAt);
  syncCacheByUser.set(userId, sorted);
  if (typeof window !== 'undefined' && window.localStorage) {
    try {
      if (sorted.length === 0) {
        window.localStorage.removeItem(`${QUEUE_STORAGE_PREFIX}${userId}`);
      } else {
        window.localStorage.setItem(`${QUEUE_STORAGE_PREFIX}${userId}`, JSON.stringify(sorted));
      }
    } catch {
      // Ignore storage limits
    }
  }
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('fs:offline-queue-changed'));
  }
}

/** Detects whether a failure is caused by offline state or a transient network transport error. */
export function isOfflineNetworkError(error?: unknown): boolean {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    return true;
  }
  if (!error) return false;
  const msg =
    typeof error === 'string'
      ? error
      : typeof error === 'object' && error !== null && 'message' in error
        ? String((error as { message: unknown }).message ?? '')
        : '';
  const name =
    typeof error === 'object' && error !== null && 'name' in error
      ? String((error as { name: unknown }).name ?? '')
      : '';
  return (
    name === 'AbortError' ||
    /failed to fetch|networkerror|network request failed|load failed|fetcherror|offline|timed out|timeout|internet connection/i.test(
      msg
    )
  );
}

/** Synchronous snapshot of queued offline mutations for immediate 0ms UI rendering. */
export function getCachedOfflineMutations(userId: string): OfflineMutationRecord[] {
  return readMirror(userId);
}

/** Hydrates RAM + sync mirror from IndexedDB on startup. */
export async function hydrateOfflineMutations(userId: string): Promise<OfflineMutationRecord[]> {
  if (!userId) return [];
  const deviceDb = await getDeviceDb();
  if (!deviceDb) return readMirror(userId);
  try {
    const idbRows = await deviceDb.getAllFromIndex('offline_mutations', 'by_user', userId);
    const localRows = readMirror(userId);
    const byId = new Map<string, OfflineMutationRecord>();
    for (const r of localRows) byId.set(r.id, r);
    for (const r of idbRows) byId.set(r.id, r);
    const merged = Array.from(byId.values()).sort((a, b) => a.createdAt - b.createdAt);
    writeMirror(userId, merged);
    return merged;
  } catch {
    return readMirror(userId);
  }
}

/** Queues a verified client-side mutation locally for automatic background replay. */
export async function enqueueOfflineMutation(
  userId: string,
  kind: OfflineMutationRecord['kind'],
  payload: unknown,
  meta?: Record<string, unknown>
): Promise<OfflineMutationRecord> {
  const record: OfflineMutationRecord = {
    id: `offline_${crypto.randomUUID()}`,
    userId,
    kind,
    payload,
    meta,
    createdAt: Date.now(),
    status: 'pending',
  };

  const next = [...readMirror(userId), record];
  writeMirror(userId, next);

  const deviceDb = await getDeviceDb();
  if (deviceDb) {
    await deviceDb.put('offline_mutations', record).catch(() => {});
  }
  return record;
}

/** Removes a single queued mutation (e.g., when a user dismisses a failed item). */
export async function removeOfflineMutation(userId: string, id: string): Promise<void> {
  if (!userId) return;
  const next = readMirror(userId).filter((r) => r.id !== id);
  writeMirror(userId, next);
  const deviceDb = await getDeviceDb();
  if (deviceDb) {
    await deviceDb.delete('offline_mutations', id).catch(() => {});
  }
}

/** Re-marks failed mutations as pending for retry on user request. */
export async function retryFailedOfflineMutations(userId: string): Promise<FlushOfflineResult> {
  if (!userId) return { syncedCount: 0, failedCount: 0, remainingCount: 0 };
  const updated = readMirror(userId).map((item) =>
    item.status === 'failed'
      ? { ...item, status: 'pending' as const, errorMessage: undefined }
      : item
  );
  writeMirror(userId, updated);
  const deviceDb = await getDeviceDb();
  if (deviceDb) {
    for (const item of updated) {
      await deviceDb.put('offline_mutations', item).catch(() => {});
    }
  }
  return flushOfflineMutations(userId);
}

/** Clears all offline queue records belonging to a signed-out user cleanly. */
export async function clearOfflineMutationsForUser(userId: string): Promise<void> {
  if (!userId) return;
  syncCacheByUser.delete(userId);
  if (typeof window !== 'undefined' && window.localStorage) {
    try {
      window.localStorage.removeItem(`${QUEUE_STORAGE_PREFIX}${userId}`);
    } catch {
      // Ignore storage restrictions
    }
  }
  const deviceDb = await getDeviceDb();
  if (deviceDb) {
    try {
      const tx = deviceDb.transaction('offline_mutations', 'readwrite');
      const keys = await tx.store.index('by_user').getAllKeys(userId);
      await Promise.all(keys.map((k) => tx.store.delete(k)));
      await tx.done;
    } catch {
      // Best-effort cleanup
    }
  }
}

export async function clearAllOfflineMutations(): Promise<void> {
  syncCacheByUser.clear();
  if (typeof window !== 'undefined' && window.localStorage) {
    try {
      for (let i = window.localStorage.length - 1; i >= 0; i -= 1) {
        const key = window.localStorage.key(i);
        if (key && key.startsWith(QUEUE_STORAGE_PREFIX)) {
          window.localStorage.removeItem(key);
        }
      }
    } catch {
      // Ignore storage restrictions
    }
  }
  const deviceDb = await getDeviceDb();
  if (deviceDb) {
    await deviceDb.clear('offline_mutations').catch(() => {});
  }
}

async function executeQueuedMutation(
  userId: string,
  item: OfflineMutationRecord
): Promise<{ error: unknown | null }> {
  switch (item.kind) {
    case 'create_expense': {
      const payload = item.payload as QueuedCreateExpensePayload;
      const { error } = await db.rpc('create_expense_with_records', payload);
      return { error };
    }
    case 'update_expense': {
      const payload = item.payload as QueuedUpdateExpensePayload;
      const { error } = await db.rpc('update_expense_with_records', payload);
      return { error };
    }
    case 'delete_expense': {
      const payload = item.payload as QueuedDeleteExpensePayload;
      const { error } = await db.rpc('delete_expense', payload);
      return { error };
    }
    case 'record_settlement': {
      const payload = item.payload as QueuedSettlementPayload;
      const { error } = await db.rpc('record_instant_settlement', payload);
      return { error };
    }
    case 'mark_notification_read': {
      const payload = item.payload as QueuedNotificationReadPayload;
      if (payload.markAll) {
        const { error } = await db
          .from('notifications')
          .update({ read_at: payload.readAt })
          .eq('user_id', userId)
          .is('read_at', null);
        return { error };
      }
      if (payload.notificationId) {
        const { error } = await db
          .from('notifications')
          .update({ read_at: payload.readAt })
          .eq('id', payload.notificationId)
          .is('read_at', null);
        return { error };
      }
      return { error: null };
    }
  }
}

/**
 * Replays pending mutations for `userId` in strict FIFO chronological order when online.
 */
export async function flushOfflineMutations(userId: string): Promise<FlushOfflineResult> {
  if (!userId) return { syncedCount: 0, failedCount: 0, remainingCount: 0 };
  const inflight = activeFlushByUser.get(userId);
  if (inflight) return inflight;

  const task = (async (): Promise<FlushOfflineResult> => {
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      const current = readMirror(userId);
      return {
        syncedCount: 0,
        failedCount: current.filter((m) => m.status === 'failed').length,
        remainingCount: current.length,
      };
    }

    const queue = [...readMirror(userId)];
    const deviceDb = await getDeviceDb();
    let syncedCount = 0;

    for (const item of queue) {
      if (item.status === 'failed') continue;
      if (typeof navigator !== 'undefined' && navigator.onLine === false) break;

      try {
        const { error } = await executeQueuedMutation(userId, item);
        if (!error) {
          syncedCount += 1;
          const remaining = readMirror(userId).filter((r) => r.id !== item.id);
          writeMirror(userId, remaining);
          if (deviceDb) await deviceDb.delete('offline_mutations', item.id).catch(() => {});
          continue;
        }

        if (isOfflineNetworkError(error)) {
          break;
        }

        const safeMessage = toSafeErrorMessage(error, 'Could not sync offline change.');
        const updatedList = readMirror(userId).map((r) =>
          r.id === item.id ? { ...r, status: 'failed' as const, errorMessage: safeMessage } : r
        );
        writeMirror(userId, updatedList);
        if (deviceDb) {
          const updatedItem = updatedList.find((r) => r.id === item.id);
          if (updatedItem) {
            await deviceDb.put('offline_mutations', updatedItem).catch(() => {});
          }
        }
      } catch (err) {
        if (isOfflineNetworkError(err)) {
          break;
        }
        const safeMessage = toSafeErrorMessage(err, 'Could not sync offline change.');
        const updatedList = readMirror(userId).map((r) =>
          r.id === item.id ? { ...r, status: 'failed' as const, errorMessage: safeMessage } : r
        );
        writeMirror(userId, updatedList);
      }
    }

    if (syncedCount > 0) {
      markLedgerCachesStale(userId);
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('fs:ledger-updated'));
      }
    }

    const finalQueue = readMirror(userId);
    return {
      syncedCount,
      failedCount: finalQueue.filter((m) => m.status === 'failed').length,
      remainingCount: finalQueue.length,
    };
  })().finally(() => {
    activeFlushByUser.delete(userId);
  });

  activeFlushByUser.set(userId, task);
  return task;
}

/** Computes net per-friend and per-group integer-paise balance deltas from pending offline actions. */
export function computeOfflineBalanceDeltas(
  userId: string,
  mutations: OfflineMutationRecord[]
): {
  friendDeltaById: Map<string, number>;
  groupDeltaById: Map<string, number>;
} {
  const friendDeltaById = new Map<string, number>();
  const groupDeltaById = new Map<string, number>();

  for (const item of mutations) {
    if (item.status === 'failed') continue;

    if (item.kind === 'record_settlement') {
      const payload = item.payload as QueuedSettlementPayload;
      const sign = payload.p_direction === 'paid' ? 1 : -1;
      const delta = sign * payload.p_amount_paise;
      friendDeltaById.set(
        payload.p_other_user_id,
        (friendDeltaById.get(payload.p_other_user_id) ?? 0) + delta
      );
      if (payload.p_group_id) {
        groupDeltaById.set(
          payload.p_group_id,
          (groupDeltaById.get(payload.p_group_id) ?? 0) + delta
        );
      }
      continue;
    }

    if (item.kind === 'create_expense') {
      const payload = item.payload as QueuedCreateExpensePayload;
      const total = payload.p_expense.amount_paise;
      if (total <= 0) continue;

      const payerMap = new Map<string, number>();
      for (const p of payload.p_payers) {
        payerMap.set(p.userId, (payerMap.get(p.userId) ?? 0) + p.amountPaise);
      }
      const shareMap = new Map<string, number>();
      for (const s of payload.p_shares) {
        shareMap.set(s.userId, (shareMap.get(s.userId) ?? 0) + s.amountPaise);
      }

      const myNet = (payerMap.get(userId) ?? 0) - (shareMap.get(userId) ?? 0);
      if (payload.p_expense.group_id) {
        groupDeltaById.set(
          payload.p_expense.group_id,
          (groupDeltaById.get(payload.p_expense.group_id) ?? 0) + myNet
        );
      }

      // Pairwise attribution: proportional allocation from net payers to net borrowers
      const participants = Array.from(new Set([...payerMap.keys(), ...shareMap.keys()]));
      const totalPaidByUser = payerMap.get(userId) ?? 0;
      const totalShareByUser = shareMap.get(userId) ?? 0;

      // Exact bilateral shortcut for standard 1-payer or 2-person splits
      if (participants.length === 2 && participants.includes(userId)) {
        const otherId = participants.find((id) => id !== userId)!;
        friendDeltaById.set(otherId, (friendDeltaById.get(otherId) ?? 0) + myNet);
      } else {
        // Group / multi-party proportional attribution against each payer vs each debtor
        for (const p of payload.p_payers) {
          for (const s of payload.p_shares) {
            if (p.userId === s.userId) continue;
            const edgeAmount = Math.round((p.amountPaise * s.amountPaise) / total);
            if (p.userId === userId) {
              friendDeltaById.set(s.userId, (friendDeltaById.get(s.userId) ?? 0) + edgeAmount);
            } else if (s.userId === userId) {
              friendDeltaById.set(p.userId, (friendDeltaById.get(p.userId) ?? 0) - edgeAmount);
            }
          }
        }
        // Zero-delta safeguard if self paid & shared alone
        void totalPaidByUser;
        void totalShareByUser;
      }
    }
  }

  return { friendDeltaById, groupDeltaById };
}
