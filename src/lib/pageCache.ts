import { getDeviceDb } from './deviceDb';

/**
 * pageCache.ts — account-scoped 3-tier client device cache:
 *   L1: Synchronous RAM Map (0ms reads)
 *   L2: Bounded synchronous localStorage (256 KB primary boot views)
 *   L3: Persistent IndexedDB store (7-day offline snapshots for detail views)
 */

export const STALE_TTL_MS = 60_000;
export const SEARCH_CACHE_TTL_MS = 60_000;
export const MAX_PERSISTED_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_ENTRIES_PER_USER = 100;
const STORAGE_PREFIX = 'fs_pc_';
const MAX_STORAGE_BYTES = 256 * 1024;

interface CacheEntry<T> {
  value: T;
  cachedAt: number;
}

interface CacheReadResult<T> {
  data: T | null;
  isStale: boolean;
}

export const CacheKey = {
  homeBalances: 'home:balances',
  friendsList: 'friends:list',
  groupsList: 'groups:list',
  activityFeed: 'activity:feed',
  notifications: 'notifications:list',
  composerDirectory: 'composer:directory',
  userProfile: 'profile:self',
  friendDetail: (friendId: string) => `friend:${friendId}`,
  groupDetail: (groupId: string) => `group:${groupId}`,
  expenseDetail: (expenseId: string) => `expense:${expenseId}`,
  userSearch: (term: string) => `search:${term.trim().toLowerCase()}`,
} as const;

const PERSISTENT_KEYS = new Set<string>([
  CacheKey.homeBalances,
  CacheKey.friendsList,
  CacheKey.groupsList,
  CacheKey.activityFeed,
  CacheKey.notifications,
  CacheKey.composerDirectory,
  CacheKey.userProfile,
]);

const PERSISTENT_PREFIXES = ['group:', 'friend:', 'expense:'] as const;

function isPersistentKey(key: string): boolean {
  return PERSISTENT_KEYS.has(key) || PERSISTENT_PREFIXES.some((prefix) => key.startsWith(prefix));
}

const store = new Map<string, Map<string, CacheEntry<unknown>>>();

function readPersistedMap(userId: string): Record<string, CacheEntry<unknown>> {
  if (typeof window === 'undefined' || !window.localStorage) return {};
  try {
    const raw = window.localStorage.getItem(`${STORAGE_PREFIX}${userId}`);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object'
      ? (parsed as Record<string, CacheEntry<unknown>>)
      : {};
  } catch {
    return {};
  }
}

function writePersistedMap(userId: string, map: Record<string, CacheEntry<unknown>>): void {
  if (typeof window === 'undefined' || !window.localStorage) return;
  try {
    const working: Record<string, CacheEntry<unknown>> = { ...map };
    let keys = Object.keys(working);
    if (keys.length === 0) {
      window.localStorage.removeItem(`${STORAGE_PREFIX}${userId}`);
      return;
    }

    let encoded = JSON.stringify(working);
    if (encoded.length > MAX_STORAGE_BYTES) {
      const sortedForEviction = keys.sort((a, b) => {
        const aPrimary = PERSISTENT_KEYS.has(a) ? 1 : 0;
        const bPrimary = PERSISTENT_KEYS.has(b) ? 1 : 0;
        if (aPrimary !== bPrimary) return aPrimary - bPrimary;
        return (working[a]?.cachedAt ?? 0) - (working[b]?.cachedAt ?? 0);
      });
      for (const candidateKey of sortedForEviction) {
        delete working[candidateKey];
        encoded = JSON.stringify(working);
        if (encoded.length <= MAX_STORAGE_BYTES) break;
      }
      keys = Object.keys(working);
      if (keys.length === 0) {
        window.localStorage.removeItem(`${STORAGE_PREFIX}${userId}`);
        return;
      }
    }

    if (encoded.length <= MAX_STORAGE_BYTES) {
      window.localStorage.setItem(`${STORAGE_PREFIX}${userId}`, encoded);
    }
  } catch {
    // Ignore storage restrictions
  }
}

function getUserStore(userId: string): Map<string, CacheEntry<unknown>> {
  let userStore = store.get(userId);
  if (!userStore) {
    userStore = new Map();
    const persisted = readPersistedMap(userId);
    const now = Date.now();
    let prunedExpired = false;
    for (const [key, entry] of Object.entries(persisted)) {
      if (entry && typeof entry.cachedAt === 'number' && 'value' in entry) {
        if (now - entry.cachedAt >= MAX_PERSISTED_AGE_MS) {
          prunedExpired = true;
          continue;
        }
        userStore.set(key, entry);
      } else {
        prunedExpired = true;
      }
    }
    if (prunedExpired) {
      syncPersistentSubset(userId, userStore);
    }
    store.set(userId, userStore);
  }
  return userStore;
}

function syncPersistentSubset(userId: string, userStore: Map<string, CacheEntry<unknown>>): void {
  const subset: Record<string, CacheEntry<unknown>> = {};
  for (const [key, entry] of userStore.entries()) {
    if (isPersistentKey(key)) {
      subset[key] = entry;
    }
  }
  writePersistedMap(userId, subset);
}

async function mirrorEntryToIdb<T>(
  userId: string,
  key: string,
  entry: CacheEntry<T>
): Promise<void> {
  const db = await getDeviceDb();
  if (!db) return;
  try {
    await db.put('page_cache', {
      compositeKey: `${userId}::${key}`,
      userId,
      cacheKey: key,
      value: entry.value,
      cachedAt: entry.cachedAt,
    });
  } catch {
    // Best-effort offline L3 mirror
  }
}

async function deleteEntryFromIdb(userId: string, key: string): Promise<void> {
  const db = await getDeviceDb();
  if (!db) return;
  try {
    await db.delete('page_cache', `${userId}::${key}`);
  } catch {
    // Best-effort cleanup
  }
}

async function clearUserFromIdb(userId: string): Promise<void> {
  const db = await getDeviceDb();
  if (!db) return;
  try {
    const tx = db.transaction('page_cache', 'readwrite');
    const keys = await tx.store.index('by_user').getAllKeys(userId);
    await Promise.all(keys.map((k) => tx.store.delete(k)));
    await tx.done;
  } catch {
    // Best-effort cleanup
  }
}

async function clearAllFromIdb(): Promise<void> {
  const db = await getDeviceDb();
  if (!db) return;
  try {
    await db.clear('page_cache');
  } catch {
    // Best-effort cleanup
  }
}

/**
 * Warms L1 memory asynchronously with deeper L3 IndexedDB entries (friends, groups, expenses)
 * that overflowed or were deferred out of synchronous 256 KB localStorage.
 */
export async function hydrateUserCacheFromIdb(userId: string): Promise<void> {
  if (!userId) return;
  const db = await getDeviceDb();
  if (!db) return;
  try {
    const rows = await db.getAllFromIndex('page_cache', 'by_user', userId);
    if (!rows.length) return;
    const userStore = getUserStore(userId);
    const now = Date.now();
    let loadedAny = false;

    for (const row of rows) {
      if (now - row.cachedAt >= MAX_PERSISTED_AGE_MS) {
        void deleteEntryFromIdb(userId, row.cacheKey);
        continue;
      }
      const existing = userStore.get(row.cacheKey);
      if (!existing || row.cachedAt > existing.cachedAt) {
        userStore.set(row.cacheKey, { value: row.value, cachedAt: row.cachedAt });
        loadedAny = true;
      }
    }

    if (loadedAny && typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('fs:cache-hydrated'));
    }
  } catch {
    // Ignore IDB hydration errors
  }
}

export function readCache<T>(
  userId: string,
  key: string,
  ttlMs: number = STALE_TTL_MS
): CacheReadResult<T> {
  if (!userId) return { data: null, isStale: true };
  const userStore = getUserStore(userId);
  const entry = userStore.get(key) as CacheEntry<T> | undefined;
  if (!entry) return { data: null, isStale: true };
  userStore.delete(key);
  userStore.set(key, entry);
  const age = Date.now() - entry.cachedAt;
  return { data: entry.value, isStale: age >= ttlMs };
}

export function writeCache<T>(userId: string, key: string, value: T): void {
  if (!userId) return;
  const userStore = getUserStore(userId);
  if (userStore.has(key)) {
    userStore.delete(key);
  } else if (userStore.size >= MAX_ENTRIES_PER_USER) {
    const oldestKey = userStore.keys().next().value;
    if (oldestKey !== undefined) {
      userStore.delete(oldestKey);
    }
  }
  const entry = { value, cachedAt: Date.now() };
  userStore.set(key, entry);
  if (isPersistentKey(key)) {
    syncPersistentSubset(userId, userStore);
    void mirrorEntryToIdb(userId, key, entry);
  }
}

export function invalidateCache(userId: string, key: string): void {
  if (!userId) return;
  const userStore = getUserStore(userId);
  userStore.delete(key);
  if (isPersistentKey(key)) {
    syncPersistentSubset(userId, userStore);
    void deleteEntryFromIdb(userId, key);
  }
}

export function invalidateCachePrefix(userId: string, prefix: string): void {
  if (!userId) return;
  const userStore = getUserStore(userId);
  let touchedPersistent = false;
  for (const k of userStore.keys()) {
    if (k.startsWith(prefix)) {
      userStore.delete(k);
      if (isPersistentKey(k)) {
        touchedPersistent = true;
        void deleteEntryFromIdb(userId, k);
      }
    }
  }
  if (touchedPersistent) {
    syncPersistentSubset(userId, userStore);
  }
}

/**
 * Marks ledger snapshots stale (`cachedAt = 0`) without erasing cached device snapshots,
 * so screens render immediately offline while revalidating automatically once online.
 */
export function markLedgerCachesStale(userId: string): void {
  if (!userId) return;
  const userStore = getUserStore(userId);
  let touchedPersistent = false;
  for (const [k, entry] of userStore.entries()) {
    if (
      k === CacheKey.homeBalances ||
      k === CacheKey.friendsList ||
      k === CacheKey.groupsList ||
      k === CacheKey.activityFeed ||
      k === CacheKey.notifications ||
      k === CacheKey.composerDirectory ||
      k.startsWith('friend:') ||
      k.startsWith('group:') ||
      k.startsWith('expense:')
    ) {
      const staleEntry = { value: entry.value, cachedAt: 0 };
      userStore.set(k, staleEntry);
      if (isPersistentKey(k)) {
        touchedPersistent = true;
        void mirrorEntryToIdb(userId, k, staleEntry);
      }
    }
  }
  if (touchedPersistent) {
    syncPersistentSubset(userId, userStore);
  }
}

export function invalidateLedgerCaches(userId: string): void {
  if (!userId) return;
  const userStore = getUserStore(userId);
  const removedKeys: string[] = [];
  for (const k of [
    CacheKey.homeBalances,
    CacheKey.friendsList,
    CacheKey.groupsList,
    CacheKey.activityFeed,
    CacheKey.notifications,
  ]) {
    if (userStore.delete(k)) removedKeys.push(k);
  }
  for (const k of userStore.keys()) {
    if (k.startsWith('friend:') || k.startsWith('group:') || k.startsWith('expense:')) {
      userStore.delete(k);
      removedKeys.push(k);
    }
  }
  syncPersistentSubset(userId, userStore);
  for (const k of removedKeys) {
    if (isPersistentKey(k)) {
      void deleteEntryFromIdb(userId, k);
    }
  }
}

export function clearCacheForUser(userId: string): void {
  store.delete(userId);
  if (typeof window !== 'undefined' && window.localStorage && userId) {
    try {
      window.localStorage.removeItem(`${STORAGE_PREFIX}${userId}`);
    } catch {
      // Ignore storage unavailability
    }
  }
  if (userId) {
    void clearUserFromIdb(userId);
  }
}

export function clearAllCaches(): void {
  store.clear();
  if (typeof window !== 'undefined' && window.localStorage) {
    try {
      for (let i = window.localStorage.length - 1; i >= 0; i -= 1) {
        const key = window.localStorage.key(i);
        if (key && key.startsWith(STORAGE_PREFIX)) {
          window.localStorage.removeItem(key);
        }
      }
    } catch {
      // Ignore storage unavailability
    }
  }
  void clearAllFromIdb();
}
