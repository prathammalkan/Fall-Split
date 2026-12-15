import { describe, expect, it, beforeEach, vi, afterEach } from 'vitest';
import {
  readCache,
  writeCache,
  invalidateCache,
  invalidateCachePrefix,
  invalidateLedgerCaches,
  markLedgerCachesStale,
  hydrateUserCacheFromIdb,
  clearCacheForUser,
  CacheKey,
  STALE_TTL_MS,
  MAX_PERSISTED_AGE_MS,
} from '../lib/pageCache';

const USER_A = 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa';
const USER_B = 'bbbbbbbb-bbbb-4bbb-bbbb-bbbbbbbbbbbb';

// Reset module-level store between tests by clearing both users
beforeEach(() => {
  clearCacheForUser(USER_A);
  clearCacheForUser(USER_B);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('pageCache — account-scoped in-memory read cache', () => {
  it('returns null and isStale=true when no entry exists', () => {
    const result = readCache<string>(USER_A, 'missing');
    expect(result.data).toBeNull();
    expect(result.isStale).toBe(true);
  });

  it('returns data and isStale=false immediately after write', () => {
    writeCache(USER_A, CacheKey.homeBalances, { owedToPaise: 100 });
    const result = readCache<{ owedToPaise: number }>(USER_A, CacheKey.homeBalances);
    expect(result.data).toEqual({ owedToPaise: 100 });
    expect(result.isStale).toBe(false);
  });

  it('returns data and isStale=true after TTL has passed', () => {
    let now = 1_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);

    writeCache(USER_A, CacheKey.friendsList, ['alice', 'bob']);
    expect(readCache<string[]>(USER_A, CacheKey.friendsList)).toEqual({
      data: ['alice', 'bob'],
      isStale: false,
    });

    now += STALE_TTL_MS + 1;
    expect(readCache<string[]>(USER_A, CacheKey.friendsList)).toEqual({
      data: ['alice', 'bob'],
      isStale: true,
    });
  });

  it('invalidateLedgerCaches clears all user ledger views including detail prefixes', () => {
    writeCache(USER_A, CacheKey.homeBalances, { netPaise: 100 });
    writeCache(USER_A, CacheKey.friendsList, ['alice']);
    writeCache(USER_A, CacheKey.friendDetail('alice'), { netPaise: 100 });
    writeCache(USER_A, CacheKey.groupDetail('g1'), { id: 'g1' });
    writeCache(USER_A, CacheKey.expenseDetail('e1'), { id: 'e1' });
    writeCache(USER_A, CacheKey.userSearch('ali'), ['alice']);

    invalidateLedgerCaches(USER_A);

    expect(readCache(USER_A, CacheKey.homeBalances).data).toBeNull();
    expect(readCache(USER_A, CacheKey.friendsList).data).toBeNull();
    expect(readCache(USER_A, CacheKey.friendDetail('alice')).data).toBeNull();
    expect(readCache(USER_A, CacheKey.groupDetail('g1')).data).toBeNull();
    expect(readCache(USER_A, CacheKey.expenseDetail('e1')).data).toBeNull();
    // Search cache is independent of ledger mutations
    expect(readCache(USER_A, CacheKey.userSearch('ali')).data).toEqual(['alice']);
  });

  it('isolates cache by userId — USER_A and USER_B do not share data', () => {
    writeCache(USER_A, CacheKey.groupsList, ['group-a']);
    writeCache(USER_B, CacheKey.groupsList, ['group-b']);

    const a = readCache<string[]>(USER_A, CacheKey.groupsList);
    const b = readCache<string[]>(USER_B, CacheKey.groupsList);

    expect(a.data).toEqual(['group-a']);
    expect(b.data).toEqual(['group-b']);
    expect(a.data).not.toEqual(b.data);
  });

  it('invalidateCache removes the specific slot', () => {
    writeCache(USER_A, CacheKey.homeBalances, { v: 1 });
    writeCache(USER_A, CacheKey.friendsList, ['x']);

    invalidateCache(USER_A, CacheKey.homeBalances);

    expect(readCache(USER_A, CacheKey.homeBalances).data).toBeNull();
    expect(readCache(USER_A, CacheKey.friendsList).data).toEqual(['x']); // unaffected
  });

  it('invalidateCache for USER_A does not affect USER_B', () => {
    writeCache(USER_A, CacheKey.homeBalances, 'a-data');
    writeCache(USER_B, CacheKey.homeBalances, 'b-data');

    invalidateCache(USER_A, CacheKey.homeBalances);

    expect(readCache(USER_A, CacheKey.homeBalances).data).toBeNull();
    expect(readCache(USER_B, CacheKey.homeBalances).data).toBe('b-data');
  });

  it('invalidateCachePrefix removes all matching keys, leaves others intact', () => {
    writeCache(USER_A, 'activity:feed', 'feed-data');
    writeCache(USER_A, 'activity:page-2', 'page2-data');
    writeCache(USER_A, CacheKey.homeBalances, 'balance-data');

    invalidateCachePrefix(USER_A, 'activity:');

    expect(readCache(USER_A, 'activity:feed').data).toBeNull();
    expect(readCache(USER_A, 'activity:page-2').data).toBeNull();
    expect(readCache(USER_A, CacheKey.homeBalances).data).toBe('balance-data'); // unaffected
  });

  it('clearCacheForUser removes ALL entries for that user, isolating the other user', () => {
    writeCache(USER_A, CacheKey.homeBalances, 'a-home');
    writeCache(USER_A, CacheKey.friendsList, 'a-friends');
    writeCache(USER_B, CacheKey.homeBalances, 'b-home');

    clearCacheForUser(USER_A);

    expect(readCache(USER_A, CacheKey.homeBalances).data).toBeNull();
    expect(readCache(USER_A, CacheKey.friendsList).data).toBeNull();
    expect(readCache(USER_B, CacheKey.homeBalances).data).toBe('b-home'); // USER_B unaffected
  });

  it('is a no-op for empty userId — does not throw', () => {
    expect(() => writeCache('', 'key', 'val')).not.toThrow();
    expect(readCache('', 'key')).toEqual({ data: null, isStale: true });
    expect(() => invalidateCache('', 'key')).not.toThrow();
    expect(() => clearCacheForUser('')).not.toThrow();
  });

  it('overwrites existing entry and resets freshness timestamp', () => {
    writeCache(USER_A, CacheKey.notifications, ['n1']);
    writeCache(USER_A, CacheKey.notifications, ['n1', 'n2']); // overwrite

    const result = readCache<string[]>(USER_A, CacheKey.notifications);
    expect(result.data).toEqual(['n1', 'n2']);
    expect(result.isStale).toBe(false);
  });

  it('CacheKey constants are defined and unique', () => {
    const values = Object.values(CacheKey);
    const unique = new Set(values);
    expect(unique.size).toBe(values.length);
    expect(values.length).toBeGreaterThanOrEqual(5);
  });

  it('stores structured objects without mutation', () => {
    const original = { owedToPaise: 500, owingPaise: 200, friends: ['a', 'b'] };
    writeCache(USER_A, 'complex', original);
    const result = readCache<typeof original>(USER_A, 'complex');
    expect(result.data).toEqual(original);
    expect(result.data).toBe(original);
  });

  it('persists primary ledger views per user in localStorage and purges on clearCacheForUser', () => {
    writeCache(USER_A, CacheKey.homeBalances, { netPaise: 4200 });
    writeCache(USER_B, CacheKey.homeBalances, { netPaise: -900 });

    const storedA = window.localStorage.getItem(`fs_pc_${USER_A}`);
    const storedB = window.localStorage.getItem(`fs_pc_${USER_B}`);
    expect(storedA).toContain('4200');
    expect(storedB).toContain('-900');

    clearCacheForUser(USER_A);
    expect(window.localStorage.getItem(`fs_pc_${USER_A}`)).toBeNull();
    expect(window.localStorage.getItem(`fs_pc_${USER_B}`)).toContain('-900');
  });

  it('expires L2 persisted entries older than MAX_PERSISTED_AGE_MS when hydrating', () => {
    const now = 2_000_000_000;
    vi.spyOn(Date, 'now').mockReturnValue(now);

    window.localStorage.setItem(
      `fs_pc_${USER_A}`,
      JSON.stringify({
        [CacheKey.homeBalances]: {
          value: { netPaise: 9999 },
          cachedAt: now - MAX_PERSISTED_AGE_MS,
        },
        [CacheKey.friendsList]: {
          value: ['fresh-friend'],
          cachedAt: now - (MAX_PERSISTED_AGE_MS - 1000),
        },
      })
    );

    const expiredResult = readCache(USER_A, CacheKey.homeBalances);
    expect(expiredResult).toEqual({ data: null, isStale: true });

    const freshResult = readCache<string[]>(USER_A, CacheKey.friendsList);
    expect(freshResult).toEqual({ data: ['fresh-friend'], isStale: true });

    const persistedAfter = window.localStorage.getItem(`fs_pc_${USER_A}`);
    expect(persistedAfter).not.toContain('9999');
    expect(persistedAfter).toContain('fresh-friend');
  });

  it('removes L2 localStorage key completely when all persisted entries have expired', () => {
    const now = 2_000_000_000;
    vi.spyOn(Date, 'now').mockReturnValue(now);

    window.localStorage.setItem(
      `fs_pc_${USER_A}`,
      JSON.stringify({
        [CacheKey.homeBalances]: {
          value: { netPaise: 1234 },
          cachedAt: now - MAX_PERSISTED_AGE_MS - 5000,
        },
      })
    );

    expect(readCache(USER_A, CacheKey.homeBalances)).toEqual({ data: null, isStale: true });
    expect(window.localStorage.getItem(`fs_pc_${USER_A}`)).toBeNull();
  });

  it('persists groupDetail (group:*) entries in L2 localStorage and enforces the 256 KB quota cleanly', () => {
    let now = 3_000_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);

    writeCache(USER_A, CacheKey.homeBalances, { netPaise: 777 });
    now += 1000;
    writeCache(USER_A, CacheKey.groupDetail('trip-goa'), {
      group: { id: 'trip-goa', name: 'Goa Trip' },
      members: [{ user_id: USER_A }],
    });

    const stored = window.localStorage.getItem(`fs_pc_${USER_A}`);
    expect(stored).toContain('group:trip-goa');
    expect(stored).toContain('Goa Trip');

    // Write an oversized group detail (~200 KB) after an older large group detail (~150 KB)
    now += 1000;
    writeCache(USER_A, CacheKey.groupDetail('old-huge'), { pad: 'x'.repeat(150_000) });
    now += 1000;
    writeCache(USER_A, CacheKey.groupDetail('new-huge'), { pad: 'y'.repeat(200_000) });

    const persistedAfter = window.localStorage.getItem(`fs_pc_${USER_A}`) ?? '';
    expect(persistedAfter.length).toBeLessThanOrEqual(256 * 1024);
    expect(persistedAfter).toContain(CacheKey.homeBalances);
    expect(persistedAfter).toContain('group:new-huge');
    expect(persistedAfter).not.toContain('group:old-huge');
  });

  it('markLedgerCachesStale keeps offline snapshots readable while marking them stale and hydrates L3 IDB', async () => {
    writeCache(USER_A, CacheKey.homeBalances, { netPaise: 500 });
    writeCache(USER_A, CacheKey.expenseDetail('exp-1'), { id: 'exp-1', title: 'Taxi' });

    markLedgerCachesStale(USER_A);

    const home = readCache<{ netPaise: number }>(USER_A, CacheKey.homeBalances);
    expect(home.data).toEqual({ netPaise: 500 });
    expect(home.isStale).toBe(true);

    await expect(hydrateUserCacheFromIdb(USER_A)).resolves.toBeUndefined();
  });
});
