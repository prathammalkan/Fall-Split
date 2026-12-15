import { openDB, type DBSchema, type IDBPDatabase } from 'idb';

export const DEVICE_DB_NAME = 'fall-split-device-v1';
export const DEVICE_DB_VERSION = 1;

export interface PersistedCacheRow {
  compositeKey: string; // `${userId}::${cacheKey}`
  userId: string;
  cacheKey: string;
  value: unknown;
  cachedAt: number;
}

export type OfflineMutationKind =
  | 'create_expense'
  | 'update_expense'
  | 'delete_expense'
  | 'record_settlement'
  | 'mark_notification_read';

export interface OfflineMutationRecord {
  id: string;
  userId: string;
  kind: OfflineMutationKind;
  payload: unknown;
  meta?: Record<string, unknown>;
  createdAt: number;
  status: 'pending' | 'failed';
  errorMessage?: string;
}

interface FallSplitDeviceSchema extends DBSchema {
  page_cache: {
    key: string;
    value: PersistedCacheRow;
    indexes: { by_user: string };
  };
  offline_mutations: {
    key: string;
    value: OfflineMutationRecord;
    indexes: { by_user: string };
  };
}

let dbPromise: Promise<IDBPDatabase<FallSplitDeviceSchema>> | null = null;

/** Opens the shared client-device IndexedDB database safely across WebView and browser runtimes. */
export async function getDeviceDb(): Promise<IDBPDatabase<FallSplitDeviceSchema> | null> {
  if (typeof indexedDB === 'undefined') return null;
  if (!dbPromise) {
    dbPromise = openDB<FallSplitDeviceSchema>(DEVICE_DB_NAME, DEVICE_DB_VERSION, {
      upgrade(db) {
        if (!db.objectStoreNames.contains('page_cache')) {
          const cacheStore = db.createObjectStore('page_cache', { keyPath: 'compositeKey' });
          cacheStore.createIndex('by_user', 'userId', { unique: false });
        }
        if (!db.objectStoreNames.contains('offline_mutations')) {
          const queueStore = db.createObjectStore('offline_mutations', { keyPath: 'id' });
          queueStore.createIndex('by_user', 'userId', { unique: false });
        }
      },
      blocked() {
        // Allow concurrent tabs to continue without crashing
      },
      terminated() {
        dbPromise = null;
      },
    }).catch(() => {
      dbPromise = null;
      return Promise.reject(new Error('IndexedDB unavailable'));
    });
  }
  try {
    return await dbPromise;
  } catch {
    return null;
  }
}
