/**
 * pageCache.ts — account-scoped two-tier (memory L1 + bounded localStorage L2) read cache.
 *
 * Provides stale-while-revalidate semantics for frequently-viewed data (home
 * balances, friends list, groups list, activity feed, detail pages, search)
 * so mobile PWA launches render immediately from device storage while refreshing
 * silently in the background.
 *
 * Design constraints:
 *  - Only non-secret ledger summary snapshots for primary views are hydrated
 *    to L2 localStorage (capped in size and scoped per userId).
 *  - Each cache slot is strictly keyed by userId and cleared synchronously from
 *    both L1 and L2 on sign-out or account switch via clearCacheForUser().
 *  - TTL-based expiry: fresh for 30 s, stale after 30 s (immediate UI render
 *    while a background refresh runs).
 */

export const STALE_TTL_MS = 30_000; // 30 seconds
export const SEARCH_CACHE_TTL_MS = 60_000; // 60 seconds for username prefix lookups
export const MAX_PERSISTED_AGE_MS = 24 * 60 * 60 * 1000; // 24 hours max L2 retention
const MAX_ENTRIES_PER_USER = 60;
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
  settlementsList: 'settlements:list',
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
  CacheKey.settlementsList,
]);

const PERSISTENT_PREFIXES = ['group:'] as const;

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
      // Evict oldest prefixed detail entries (e.g. group:*) first, then primary keys if still over quota.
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
    // Ignore QuotaExceeded / private-mode storage restrictions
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
  userStore.set(key, { value, cachedAt: Date.now() });
  if (isPersistentKey(key)) {
    syncPersistentSubset(userId, userStore);
  }
}

export function invalidateCache(userId: string, key: string): void {
  if (!userId) return;
  const userStore = getUserStore(userId);
  userStore.delete(key);
  if (isPersistentKey(key)) {
    syncPersistentSubset(userId, userStore);
  }
}

export function invalidateCachePrefix(userId: string, prefix: string): void {
  if (!userId) return;
  const userStore = getUserStore(userId);
  let touchedPersistent = false;
  for (const k of userStore.keys()) {
    if (k.startsWith(prefix)) {
      userStore.delete(k);
      if (isPersistentKey(k)) touchedPersistent = true;
    }
  }
  if (touchedPersistent) {
    syncPersistentSubset(userId, userStore);
  }
}

export function invalidateLedgerCaches(userId: string): void {
  if (!userId) return;
  const userStore = getUserStore(userId);
  userStore.delete(CacheKey.homeBalances);
  userStore.delete(CacheKey.friendsList);
  userStore.delete(CacheKey.groupsList);
  userStore.delete(CacheKey.activityFeed);
  userStore.delete(CacheKey.notifications);
  userStore.delete(CacheKey.settlementsList);
  for (const k of userStore.keys()) {
    if (k.startsWith('friend:') || k.startsWith('group:') || k.startsWith('expense:')) {
      userStore.delete(k);
    }
  }
  syncPersistentSubset(userId, userStore);
}

/** Call on sign-out or account switch to prevent another account from seeing prior data. */
export function clearCacheForUser(userId: string): void {
  store.delete(userId);
  if (typeof window !== 'undefined' && window.localStorage && userId) {
    try {
      window.localStorage.removeItem(`${STORAGE_PREFIX}${userId}`);
    } catch {
      // Ignore storage unavailability
    }
  }
}

/** Clear all cached entries across all users (primarily for test isolation). */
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
}
