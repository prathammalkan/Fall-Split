import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { Camera, Check, Clock, QrCode, Search, Sparkles, UserPlus, Users, X } from 'lucide-react';
import { useAuth } from '../auth/AuthContext';
import { PageHeader } from '../../app/PageHeader';
import { ROUTES } from '../../app/routes';
import { Avatar } from '../../components/ui/Avatar';
import { EmptyState } from '../../components/ui/EmptyState';
import { ErrorMessage } from '../../components/ui/ErrorMessage';
import { Spinner } from '../../components/ui/Spinner';
import { toSafeErrorMessage } from '../../lib/errorMessages';
import { formatINR } from '../../lib/formatINR';
import {
  CacheKey,
  STALE_TTL_MS,
  SEARCH_CACHE_TTL_MS,
  invalidateLedgerCaches,
  readCache,
  writeCache,
} from '../../lib/pageCache';
import { computeOfflineBalanceDeltas, getCachedOfflineMutations } from '../../lib/offlineSyncQueue';
import { consumeRateLimit, formatRateLimitMessage, RATE_LIMITS } from '../../lib/rateLimiter';
import { db, supabase } from '../../lib/supabase';
import type { FriendBalanceItem, Profile, SuggestedFriendProfile } from '../../types';
import { ShareInviteModal } from './ShareInviteModal';

interface PendingRequestItem {
  id: string;
  profile: Profile;
  direction: 'sent' | 'received';
}

interface SearchCandidate {
  id: string;
  username: string;
  display_name: string;
  avatar_url: string | null;
}

interface FriendsSnapshot {
  friends: FriendBalanceItem[];
  pending: PendingRequestItem[];
}

function getProfileFromRelation(
  row: { sender?: Profile | Profile[] | null; receiver?: Profile | Profile[] | null },
  key: 'sender' | 'receiver'
): Profile | null {
  const val = row[key];
  if (Array.isArray(val)) return val[0] ?? null;
  return val ?? null;
}

/**
 * Friends directory with live @username search, group co-splitter suggestions, QR invite & scan.
 */
export function FriendsPage() {
  const { user } = useAuth();
  const navigate = useNavigate();

  const [friends, setFriends] = useState<FriendBalanceItem[]>([]);
  const [pending, setPending] = useState<PendingRequestItem[]>([]);
  const [suggested, setSuggested] = useState<SuggestedFriendProfile[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [searchQuery, setSearchQuery] = useState('');
  const [searchResults, setSearchResults] = useState<SearchCandidate[]>([]);
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);

  const [actionLoadingId, setActionLoadingId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [inviteMode, setInviteMode] = useState<'qr' | 'scan' | null>(null);

  const searchVersionRef = useRef(0);

  const loadFriends = useCallback(
    async (forceNetwork = false) => {
      if (!user) return;

      const cached = readCache<FriendsSnapshot>(user.id, CacheKey.friendsList, STALE_TTL_MS);
      if (cached.data !== null) {
        setFriends(cached.data.friends);
        setPending(cached.data.pending);
        setLoading(false);
        if (
          (!cached.isStale && !forceNetwork) ||
          (typeof navigator !== 'undefined' && navigator.onLine === false)
        ) {
          return;
        }
        setRefreshing(true);
      } else {
        setLoading(true);
      }
      setLoadError(null);

      try {
        const [requestsRes, balancesRes, suggestedRes] = await Promise.all([
          db
            .from('friend_requests')
            .select(
              'id, sender_id, receiver_id, status, sender:profiles!friend_requests_sender_id_fkey(*), receiver:profiles!friend_requests_receiver_id_fkey(*)'
            )
            .in('status', ['pending', 'accepted']),
          supabase.rpc('get_friend_balances'),
          typeof db?.rpc === 'function'
            ? db.rpc('get_suggested_friends')
            : Promise.resolve({ data: [], error: null }),
        ]);

        if (requestsRes.error) throw requestsRes.error;
        if (balancesRes.error) throw balancesRes.error;

        const balanceMap = new Map<string, number>();
        for (const row of (balancesRes.data ?? []) as Array<{
          other_user_id: string;
          net_paise: number;
        }>) {
          balanceMap.set(row.other_user_id, Number(row.net_paise ?? 0));
        }

        const acceptedList: FriendBalanceItem[] = [];
        const pendingList: PendingRequestItem[] = [];

        for (const row of (requestsRes.data ?? []) as Array<{
          id: string;
          sender_id: string;
          receiver_id: string;
          status: string;
          sender?: Profile | Profile[] | null;
          receiver?: Profile | Profile[] | null;
        }>) {
          const isSender = row.sender_id === user.id;
          const counterpart = isSender
            ? getProfileFromRelation(row, 'receiver')
            : getProfileFromRelation(row, 'sender');
          if (!counterpart || counterpart.deleted_at) continue;

          if (row.status === 'accepted') {
            acceptedList.push({
              profile: counterpart,
              friendRequestId: row.id,
              netPaise: balanceMap.get(counterpart.id) ?? 0,
            });
          } else if (row.status === 'pending') {
            pendingList.push({
              id: row.id,
              profile: counterpart,
              direction: isSender ? 'sent' : 'received',
            });
          }
        }

        acceptedList.sort(
          (a, b) =>
            Math.abs(b.netPaise) - Math.abs(a.netPaise) ||
            a.profile.display_name.localeCompare(b.profile.display_name)
        );

        setFriends(acceptedList);
        setPending(pendingList);
        if (!suggestedRes.error && Array.isArray(suggestedRes.data)) {
          setSuggested(suggestedRes.data as SuggestedFriendProfile[]);
        }

        writeCache(user.id, CacheKey.friendsList, {
          friends: acceptedList,
          pending: pendingList,
        });
      } catch {
        if (cached.data === null) {
          setLoadError('Could not load friends right now. Check your connection and try again.');
        }
      } finally {
        setLoading(false);
        setRefreshing(false);
      }
    },
    [user]
  );

  useEffect(() => {
    void loadFriends();
  }, [loadFriends]);

  const [queueEpoch, setQueueEpoch] = useState(0);
  useEffect(() => {
    const bump = () => setQueueEpoch((n) => n + 1);
    const onLedger = () => void loadFriends(true);
    window.addEventListener('fs:offline-queue-changed', bump);
    window.addEventListener('fs:ledger-updated', onLedger);
    return () => {
      window.removeEventListener('fs:offline-queue-changed', bump);
      window.removeEventListener('fs:ledger-updated', onLedger);
    };
  }, [loadFriends]);

  const displayedFriends = useMemo(() => {
    if (!user?.id) return friends;
    const mutations = getCachedOfflineMutations(user.id);
    if (mutations.length === 0) return friends;
    const { friendDeltaById } = computeOfflineBalanceDeltas(user.id, mutations);
    return friends.map((f) => ({
      ...f,
      netPaise: f.netPaise + (friendDeltaById.get(f.profile.id) ?? 0),
    }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [friends, user?.id, queueEpoch]);

  const runSearch = useCallback(
    async (query: string) => {
      const version = ++searchVersionRef.current;
      const clean = query.trim().replace(/^@+/, '');
      setSearchError(null);

      if (clean.length < 2) {
        setSearchResults([]);
        setSearching(false);
        return;
      }

      if (user?.id) {
        const cached = readCache<SearchCandidate[]>(
          user.id,
          CacheKey.userSearch(clean),
          SEARCH_CACHE_TTL_MS
        );
        if (cached.data !== null && !cached.isStale) {
          setSearchResults(cached.data);
          setSearching(false);
          return;
        }
      }

      const limitResult = consumeRateLimit('usernameSearch', RATE_LIMITS.usernameSearch, user?.id);
      if (!limitResult.allowed) {
        setSearching(false);
        setSearchError(formatRateLimitMessage('searches', limitResult.retryAfterSeconds));
        return;
      }

      setSearching(true);
      try {
        let rows: SearchCandidate[] = [];
        let err: unknown = null;

        if (typeof db?.rpc === 'function') {
          const res = await db.rpc('search_discoverable_profiles', { p_prefix: clean });
          rows = (res.data ?? []) as SearchCandidate[];
          err = res.error;
        } else {
          const escaped = clean.replace(/[\\%_]/g, '\\$&');
          const res = await supabase
            .from('discoverable_profiles')
            .select('id, username, display_name, avatar_url')
            .ilike('username', `${escaped}%`)
            .neq('id', user?.id ?? '')
            .limit(10);
          rows = (res.data ?? []) as SearchCandidate[];
          err = res.error;
        }

        if (version !== searchVersionRef.current) return;
        if (err) {
          setSearchResults([]);
          setSearchError('Could not search people right now.');
          return;
        }

        const filtered = rows.filter((r) => r.id !== (user?.id ?? ''));
        setSearchResults(filtered);
        if (user?.id) {
          writeCache(user.id, CacheKey.userSearch(clean), filtered);
        }
      } catch {
        if (version === searchVersionRef.current) {
          setSearchResults([]);
          setSearchError('Could not search people right now.');
        }
      } finally {
        if (version === searchVersionRef.current) setSearching(false);
      }
    },
    [user]
  );

  useEffect(() => {
    const timer = setTimeout(() => void runSearch(searchQuery), 300);
    return () => clearTimeout(timer);
  }, [runSearch, searchQuery]);

  const sendFriendRequest = async (receiverId: string) => {
    if (!user || actionLoadingId) return;
    const limitResult = consumeRateLimit('friendRequest', RATE_LIMITS.friendRequest, user.id);
    if (!limitResult.allowed) {
      setActionError(formatRateLimitMessage('friend requests', limitResult.retryAfterSeconds));
      return;
    }

    setActionError(null);
    setActionLoadingId(receiverId);
    try {
      const res =
        typeof db?.rpc === 'function'
          ? await db.rpc('send_friend_request', { p_receiver_id: receiverId })
          : await db
              .from('friend_requests')
              .insert({ sender_id: user.id, receiver_id: receiverId });

      if (res.error) {
        setActionError(toSafeErrorMessage(res.error, 'Could not send friend request right now.'));
        return;
      }

      setSearchQuery('');
      setSearchResults([]);
      invalidateLedgerCaches(user.id);
      await loadFriends(true);
    } catch {
      setActionError('Could not send friend request. Check your connection and try again.');
    } finally {
      setActionLoadingId(null);
    }
  };

  const respondToRequest = async (
    requestId: string,
    status: 'accepted' | 'rejected' | 'cancelled'
  ) => {
    if (!user || actionLoadingId) return;
    const prevPending = pending;
    const prevFriends = friends;
    const target = pending.find((p) => p.id === requestId);

    setActionError(null);
    setActionLoadingId(requestId);
    setPending((curr) => curr.filter((p) => p.id !== requestId));
    if (status === 'accepted' && target) {
      setFriends((curr) =>
        curr.some((f) => f.profile.id === target.profile.id)
          ? curr
          : [...curr, { profile: target.profile, friendRequestId: target.id, netPaise: 0 }]
      );
    }

    try {
      const { data, error } = await db
        .from('friend_requests')
        .update({ status })
        .eq('id', requestId)
        .select('id')
        .maybeSingle();

      if (error || !data) {
        setPending(prevPending);
        setFriends(prevFriends);
        setActionError('Could not update request. Please try again.');
        return;
      }

      invalidateLedgerCaches(user.id);
      await loadFriends(true);
    } catch {
      setPending(prevPending);
      setFriends(prevFriends);
      setActionError('Could not update request. Check your connection and try again.');
    } finally {
      setActionLoadingId(null);
    }
  };

  const friendIds = useMemo(() => new Set(friends.map((f) => f.profile.id)), [friends]);
  const pendingMap = useMemo(() => {
    const map = new Map<string, PendingRequestItem>();
    for (const req of pending) map.set(req.profile.id, req);
    return map;
  }, [pending]);

  const filteredSuggestions = useMemo(
    () => suggested.filter((person) => !friendIds.has(person.id) && !pendingMap.has(person.id)),
    [friendIds, pendingMap, suggested]
  );

  return (
    <div>
      <PageHeader
        title="Friends"
        subtitle={refreshing ? 'Refreshing…' : undefined}
        actions={
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => setInviteMode('scan')}
              className="btn-ghost min-h-9 rounded-full px-2.5 text-xs font-medium"
              aria-label="Scan invite QR"
            >
              <Camera size={16} aria-hidden="true" />
              Scan
            </button>
            <button
              type="button"
              onClick={() => setInviteMode('qr')}
              className="btn-primary min-h-9 rounded-full px-3 text-xs font-semibold"
              aria-label="Invite friend"
            >
              <QrCode size={15} aria-hidden="true" />
              Invite
            </button>
          </div>
        }
      />

      <div className="page-content space-y-5 pt-4">
        {/* Search by @username */}
        <div className="relative">
          <Search
            size={16}
            className="text-muted pointer-events-none absolute top-1/2 left-3.5 -translate-y-1/2"
            aria-hidden="true"
          />
          <input
            type="search"
            value={searchQuery}
            onChange={(event) => setSearchQuery(event.target.value)}
            placeholder="Search @username to add…"
            aria-label="Search people by username"
            className="input pr-9 pl-10"
          />
          {searching && (
            <div className="absolute top-1/2 right-3.5 -translate-y-1/2">
              <Spinner size={15} />
            </div>
          )}
        </div>

        {actionError && <ErrorMessage message={actionError} />}
        {searchError && <ErrorMessage message={searchError} />}

        {/* Search results */}
        {searchQuery.trim().replace(/^@+/, '').length >= 2 && !searching && (
          <section
            aria-label="Search results"
            className="card-grouped divide-y divide-[rgb(var(--color-border)/0.7)]"
          >
            {searchResults.length === 0 ? (
              <p className="text-muted px-4 py-3 text-sm">
                No match for &ldquo;{searchQuery.trim()}&rdquo;. Share your QR invite instead.
              </p>
            ) : (
              searchResults.map((person) => {
                const existingFriend = friendIds.has(person.id);
                const pendingReq = pendingMap.get(person.id);
                return (
                  <div
                    key={person.id}
                    className="flex items-center justify-between gap-3 px-4 py-3"
                  >
                    <div className="flex min-w-0 items-center gap-3">
                      <Avatar src={person.avatar_url} name={person.display_name} size={38} />
                      <div className="min-w-0">
                        <p className="text-primary truncate text-sm font-medium">
                          {person.display_name}
                        </p>
                        <p className="text-muted truncate text-xs">@{person.username}</p>
                      </div>
                    </div>
                    {existingFriend ? (
                      <Link
                        to={ROUTES.friendDetail(person.id)}
                        className="chip text-xs font-medium"
                      >
                        Friends
                      </Link>
                    ) : pendingReq ? (
                      <span className="chip text-xs">
                        {pendingReq.direction === 'sent' ? 'Requested' : 'Incoming'}
                      </span>
                    ) : (
                      <button
                        type="button"
                        onClick={() => void sendFriendRequest(person.id)}
                        disabled={actionLoadingId === person.id}
                        className="btn-primary min-h-8 rounded-full px-3 text-xs"
                      >
                        {actionLoadingId === person.id ? (
                          <Spinner size={14} />
                        ) : (
                          <>
                            <UserPlus size={14} aria-hidden="true" /> Add
                          </>
                        )}
                      </button>
                    )}
                  </div>
                );
              })
            )}
          </section>
        )}

        {/* Pending requests */}
        {pending.length > 0 && (
          <section aria-labelledby="pending-requests-heading">
            <h2 id="pending-requests-heading" className="section-label">
              Pending Requests ({pending.length})
            </h2>
            <div className="card-grouped divide-y divide-[rgb(var(--color-border)/0.7)]">
              {pending.map((req) => (
                <div key={req.id} className="flex items-center justify-between gap-3 px-4 py-3">
                  <div className="flex min-w-0 items-center gap-3">
                    <Avatar
                      src={req.profile.avatar_url}
                      name={req.profile.display_name}
                      size={40}
                    />
                    <div className="min-w-0">
                      <p className="text-primary truncate text-sm font-medium">
                        {req.profile.display_name}
                      </p>
                      <p className="text-muted truncate text-xs">
                        @{req.profile.username} ·{' '}
                        {req.direction === 'received' ? 'Wants to connect' : 'Sent by you'}
                      </p>
                    </div>
                  </div>
                  {req.direction === 'received' ? (
                    <div className="flex items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => void respondToRequest(req.id, 'accepted')}
                        disabled={actionLoadingId === req.id}
                        className="btn-primary min-h-8 rounded-full px-3 text-xs"
                        aria-label={`Accept ${req.profile.display_name}`}
                      >
                        <Check size={14} aria-hidden="true" />
                        Accept
                      </button>
                      <button
                        type="button"
                        onClick={() => void respondToRequest(req.id, 'rejected')}
                        disabled={actionLoadingId === req.id}
                        className="btn-ghost min-h-8 rounded-full p-2"
                        aria-label={`Decline ${req.profile.display_name}`}
                      >
                        <X size={15} />
                      </button>
                    </div>
                  ) : (
                    <button
                      type="button"
                      onClick={() => void respondToRequest(req.id, 'cancelled')}
                      disabled={actionLoadingId === req.id}
                      className="btn-secondary min-h-8 rounded-full px-3 text-xs"
                    >
                      <Clock size={12} aria-hidden="true" />
                      Cancel
                    </button>
                  )}
                </div>
              ))}
            </div>
          </section>
        )}

        {/* Friends list */}
        <section aria-labelledby="friends-list-heading">
          <h2 id="friends-list-heading" className="section-label">
            Your Friends{displayedFriends.length > 0 ? ` (${displayedFriends.length})` : ''}
          </h2>
          {loading ? (
            <div className="flex justify-center py-12">
              <Spinner size={28} />
            </div>
          ) : loadError ? (
            <ErrorMessage message={loadError} retry={() => void loadFriends(true)} />
          ) : displayedFriends.length === 0 ? (
            <EmptyState
              icon={Users}
              title="No friends connected yet"
              description="Share your QR code or search by @username to start splitting bills."
              action={
                <button type="button" onClick={() => setInviteMode('qr')} className="btn-primary">
                  <QrCode size={16} aria-hidden="true" />
                  Share Invite QR
                </button>
              }
            />
          ) : (
            <div className="card-grouped divide-y divide-[rgb(var(--color-border)/0.7)]">
              {displayedFriends.map((item) => (
                <Link
                  key={item.profile.id}
                  to={ROUTES.friendDetail(item.profile.id)}
                  className="list-row"
                >
                  <Avatar
                    src={item.profile.avatar_url}
                    name={item.profile.display_name}
                    size={42}
                  />
                  <div className="min-w-0 flex-1">
                    <p className="text-primary truncate text-[15px] font-medium">
                      {item.profile.display_name}
                    </p>
                    <p className="text-muted truncate text-xs">@{item.profile.username}</p>
                  </div>
                  <div className="text-right">
                    {item.netPaise > 0 ? (
                      <>
                        <p className="text-positive text-sm font-semibold tabular-nums">
                          {formatINR(item.netPaise)}
                        </p>
                        <p className="text-muted text-[11px]">owes you</p>
                      </>
                    ) : item.netPaise < 0 ? (
                      <>
                        <p className="text-negative text-sm font-semibold tabular-nums">
                          {formatINR(Math.abs(item.netPaise))}
                        </p>
                        <p className="text-muted text-[11px]">you owe</p>
                      </>
                    ) : (
                      <span className="text-muted text-xs font-medium">Settled</span>
                    )}
                  </div>
                </Link>
              ))}
            </div>
          )}
        </section>

        {/* Suggested people from shared groups */}
        {filteredSuggestions.length > 0 && (
          <section aria-labelledby="suggested-friends-heading">
            <h2 id="suggested-friends-heading" className="section-label flex items-center gap-1.5">
              <Sparkles size={12} aria-hidden="true" />
              From your groups
            </h2>
            <div className="card-grouped divide-y divide-[rgb(var(--color-border)/0.7)]">
              {filteredSuggestions.map((person) => (
                <div key={person.id} className="flex items-center justify-between gap-3 px-4 py-3">
                  <div className="flex min-w-0 items-center gap-3">
                    <Avatar src={person.avatar_url} name={person.display_name} size={38} />
                    <div className="min-w-0">
                      <p className="text-primary truncate text-sm font-medium">
                        {person.display_name}
                      </p>
                      <p className="text-muted truncate text-xs">
                        @{person.username} · {person.shared_groups_count} shared{' '}
                        {person.shared_groups_count === 1 ? 'group' : 'groups'}
                      </p>
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => void sendFriendRequest(person.id)}
                    disabled={actionLoadingId === person.id}
                    className="btn-secondary min-h-8 rounded-full px-3 text-xs"
                  >
                    {actionLoadingId === person.id ? (
                      <Spinner size={14} />
                    ) : (
                      <>
                        <UserPlus size={13} aria-hidden="true" /> Add
                      </>
                    )}
                  </button>
                </div>
              ))}
            </div>
          </section>
        )}
      </div>

      {inviteMode && (
        <ShareInviteModal
          type="friend"
          initialTab={inviteMode}
          onClose={() => setInviteMode(null)}
          onScanToken={(token) => navigate(ROUTES.invite(token))}
        />
      )}
    </div>
  );
}
