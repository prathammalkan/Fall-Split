import { lazy, Suspense, useEffect, useState, useCallback, useRef, useMemo } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import {
  UserPlus,
  Search,
  Users,
  ChevronRight,
  Clock,
  Check,
  X,
  Share2,
  QrCode,
  Camera,
} from 'lucide-react';
import { useAuth } from '../../context/AuthContext';
import { supabase, db } from '../../lib/supabase';
import {
  readCache,
  writeCache,
  invalidateLedgerCaches,
  CacheKey,
  SEARCH_CACHE_TTL_MS,
} from '../../lib/pageCache';
import { consumeRateLimit, formatRateLimitMessage, RATE_LIMITS } from '../../lib/rateLimiter';
import { formatINR } from '../../lib/money';
import { Avatar } from '../../components/ui/Avatar';
import { PageHeader } from '../../components/layout/PageHeader';
import { EmptyState } from '../../components/ui/EmptyState';
import { Spinner } from '../../components/ui/Spinner';
import { ErrorMessage } from '../../components/ui/ErrorMessage';
import type { Profile } from '../../types';

const ShareInviteModal = lazy(() =>
  import('../../components/ui/ShareInviteModal').then((m) => ({ default: m.ShareInviteModal }))
);
const InviteQrScanner = lazy(() =>
  import('../../components/ui/InviteQrScanner').then((m) => ({ default: m.InviteQrScanner }))
);

interface FriendWithBalance {
  profile: Profile;
  friendRequestId: string;
  netPaise: number;
}

interface PendingRequest {
  id: string;
  profile: Profile;
  direction: 'received' | 'sent';
  createdAt: string;
}

interface RawRequest {
  id: string;
  sender_id: string;
  receiver_id: string;
  status: string;
  created_at: string;
}

export function FriendsPage() {
  const { user, emailVerified } = useAuth();
  const navigate = useNavigate();
  const [friends, setFriends] = useState<FriendWithBalance[]>([]);
  const [pending, setPending] = useState<PendingRequest[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [searchResults, setSearchResults] = useState<Profile[]>([]);
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [requestActionLoading, setRequestActionLoading] = useState<string | null>(null);
  const [showInviteModal, setShowInviteModal] = useState(false);
  const [showInviteScanner, setShowInviteScanner] = useState(false);
  const searchVersion = useRef(0);

  const handleInviteScan = useCallback(
    (token: string) => {
      setShowInviteScanner(false);
      navigate(`/invite/${token}`);
    },
    [navigate]
  );

  const load = useCallback(
    async (forceRefresh = false) => {
      if (!user) return;
      const userId = user.id;
      // Serve cached friends immediately (stale-while-revalidate)
      const cached = readCache<{ friends: FriendWithBalance[]; pending: PendingRequest[] }>(
        userId,
        CacheKey.friendsList
      );
      if (cached.data !== null) {
        setFriends(cached.data.friends);
        setPending(cached.data.pending);
        setLoading(false);
        if (!cached.isStale && !forceRefresh) {
          return;
        }
        setRefreshing(true);
      } else {
        setLoading(true);
      }
      setLoadError(null);
      try {
        const [requestsRes, balancesRes] = await Promise.all([
          supabase
            .from('friend_requests')
            .select('id, sender_id, receiver_id, status, created_at')
            .or(`sender_id.eq.${user.id},receiver_id.eq.${user.id}`),
          supabase.rpc('get_friend_balances'),
        ]);
        if (requestsRes.error) throw requestsRes.error;
        if (balancesRes.error) throw balancesRes.error;

        const requests = (requestsRes.data ?? []) as unknown as RawRequest[];
        if (requests.length === 0) {
          setFriends([]);
          setPending([]);
          writeCache(userId, CacheKey.friendsList, { friends: [], pending: [] });
          return;
        }

        const otherIds = requests.map((r) =>
          r.sender_id === user.id ? r.receiver_id : r.sender_id
        );

        const profilesRes =
          otherIds.length > 0
            ? await supabase
                .from('discoverable_profiles')
                .select('id, username, display_name, avatar_url')
                .in('id', otherIds)
            : { data: [] as Profile[], error: null };

        if (profilesRes.error) throw profilesRes.error;

        const profiles = (profilesRes.data ?? []) as unknown as Profile[];
        const profileMap = new Map<string, Profile>();
        for (const prof of profiles) {
          profileMap.set(prof.id, prof);
        }

        const balanceMap = new Map<string, number>();
        for (const b of (balancesRes.data ?? []) as {
          other_user_id: string;
          net_paise: number;
        }[]) {
          balanceMap.set(b.other_user_id, b.net_paise);
        }

        const accepted: FriendWithBalance[] = [];
        const pendingList: PendingRequest[] = [];

        for (const req of requests) {
          const otherId = req.sender_id === user.id ? req.receiver_id : req.sender_id;
          const prof = profileMap.get(otherId);
          if (!prof) continue;

          if (req.status === 'accepted') {
            accepted.push({
              profile: prof,
              friendRequestId: req.id,
              netPaise: balanceMap.get(otherId) ?? 0,
            });
          } else if (req.status === 'pending') {
            pendingList.push({
              id: req.id,
              profile: prof,
              direction: req.sender_id === user.id ? 'sent' : 'received',
              createdAt: req.created_at,
            });
          }
        }

        // Sort friends: those with outstanding balances first, then alphabetically
        accepted.sort(
          (a, b) =>
            Math.abs(b.netPaise) - Math.abs(a.netPaise) ||
            a.profile.display_name.localeCompare(b.profile.display_name)
        );

        setFriends(accepted);
        setPending(pendingList);
        writeCache(userId, CacheKey.friendsList, { friends: accepted, pending: pendingList });
      } catch {
        if (cached.data === null) {
          setLoadError('Could not load friends and balances. Check your connection and try again.');
        }
      } finally {
        setLoading(false);
        setRefreshing(false);
      }
    },
    [user]
  );

  useEffect(() => {
    void load();
  }, [load]);

  const search = useCallback(
    async (query: string) => {
      const version = ++searchVersion.current;
      const trimmed = query.trim();
      setSearchError(null);
      if (!trimmed || trimmed.length < 2) {
        setSearchResults([]);
        setSearching(false);
        return;
      }

      if (user?.id) {
        const cachedSearch = readCache<Profile[]>(
          user.id,
          CacheKey.userSearch(trimmed),
          SEARCH_CACHE_TTL_MS
        );
        if (cachedSearch.data !== null && !cachedSearch.isStale) {
          setSearchResults(cachedSearch.data);
          setSearching(false);
          return;
        }
      }

      const limitResult = consumeRateLimit('usernameSearch', RATE_LIMITS.usernameSearch, user?.id);
      if (!limitResult.allowed) {
        setSearching(false);
        setSearchError(formatRateLimitMessage('username searches', limitResult.retryAfterSeconds));
        return;
      }

      setSearching(true);
      try {
        const escapedPrefix = trimmed.replace(/[\\%_]/g, '\\$&');
        const { data, error } = await supabase
          .from('discoverable_profiles')
          .select('id, username, display_name, avatar_url')
          .ilike('username', `${escapedPrefix}%`)
          .neq('id', user?.id ?? '')
          .limit(10);
        if (version !== searchVersion.current) return;
        if (error) {
          setSearchResults([]);
          setSearchError('Could not search users. Check your connection and try again.');
        } else {
          const fresh = (data ?? []) as unknown as Profile[];
          setSearchResults(fresh);
          if (user?.id) {
            writeCache(user.id, CacheKey.userSearch(trimmed), fresh);
          }
        }
      } catch {
        if (version === searchVersion.current) {
          setSearchResults([]);
          setSearchError('Could not search users. Check your connection and try again.');
        }
      } finally {
        if (version === searchVersion.current) setSearching(false);
      }
    },
    [user]
  );

  useEffect(() => {
    const t = setTimeout(() => {
      void search(searchQuery);
    }, 300);
    return () => clearTimeout(t);
  }, [searchQuery, search]);

  const sendRequest = async (receiverId: string) => {
    if (!user) return;
    const limitResult = consumeRateLimit('friendRequest', RATE_LIMITS.friendRequest, user.id);
    if (!limitResult.allowed) {
      setActionError(formatRateLimitMessage('friend requests', limitResult.retryAfterSeconds));
      return;
    }
    setActionError(null);
    setRequestActionLoading(receiverId);
    try {
      const { error } = await db
        .from('friend_requests')
        .insert({ sender_id: user.id, receiver_id: receiverId });
      if (error) {
        setActionError(
          'Could not send friend request. You may already have a connection with this person.'
        );
        return;
      }
      setSearchQuery('');
      setSearchResults([]);
      invalidateLedgerCaches(user.id);
      void load(true);
    } catch {
      setActionError('Could not send friend request. Check your connection and try again.');
    } finally {
      setRequestActionLoading(null);
    }
  };

  const respondToRequest = async (
    requestId: string,
    status: 'accepted' | 'rejected' | 'cancelled'
  ) => {
    const prevPending = pending;
    const prevFriends = friends;
    const targetReq = pending.find((r) => r.id === requestId);

    setActionError(null);
    setRequestActionLoading(requestId);
    setPending((prev) => prev.filter((r) => r.id !== requestId));
    if (status === 'accepted' && targetReq) {
      setFriends((prev) =>
        prev.some((f) => f.profile.id === targetReq.profile.id)
          ? prev
          : [
              ...prev,
              {
                profile: targetReq.profile,
                friendRequestId: targetReq.id,
                netPaise: 0,
              },
            ]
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
        setActionError(
          status === 'accepted'
            ? 'Could not accept request.'
            : status === 'rejected'
              ? 'Could not decline request.'
              : 'Could not cancel request.'
        );
        return;
      }
      if (user?.id) {
        invalidateLedgerCaches(user.id);
      }
      void load(true);
    } catch {
      setPending(prevPending);
      setFriends(prevFriends);
      setActionError('Could not update friend request. Check your connection and try again.');
    } finally {
      setRequestActionLoading(null);
    }
  };

  const showSearch = searchQuery.length > 0;
  const filteredFriends = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return friends;
    return friends.filter(
      (f) =>
        f.profile.display_name.toLowerCase().includes(q) ||
        f.profile.username.toLowerCase().includes(q)
    );
  }, [friends, searchQuery]);

  return (
    <div>
      <PageHeader
        title="Friends"
        subtitle={refreshing ? 'Refreshing…' : undefined}
        actions={
          <div className="flex items-center gap-1">
            <button
              onClick={() => setShowInviteScanner(true)}
              className="btn-ghost rounded-full p-2"
              aria-label="Scan invitation QR code"
            >
              <Camera size={20} />
            </button>
            <button
              onClick={() => setShowInviteModal(true)}
              className="btn-ghost rounded-full p-2"
              aria-label="Invite friends via QR code or link"
            >
              <Share2 size={20} />
            </button>
          </div>
        }
      />
      <div className="page-content pt-4">
        {actionError && <ErrorMessage message={actionError} />}
        {loadError && <ErrorMessage message={loadError} retry={() => void load(true)} />}

        {/* Search */}
        <div className="relative mb-4">
          <Search
            size={16}
            className="text-muted absolute top-1/2 left-3 -translate-y-1/2"
            aria-hidden="true"
          />
          <input
            type="search"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="Find someone by username…"
            className="input pl-9"
            autoComplete="off"
            aria-label="Search users by username"
          />
          {searching && (
            <div className="absolute top-1/2 right-3 -translate-y-1/2">
              <Spinner size={16} />
            </div>
          )}
        </div>

        {/* Search results */}
        {showSearch && (
          <div className="card mb-4 overflow-hidden p-0" role="listbox" aria-label="Search results">
            {searchError && <ErrorMessage message={searchError} />}
            {searchResults.length === 0 && !searching && !searchError && (
              <p className="text-muted p-4 text-center text-sm">
                No users found for "{searchQuery}"
              </p>
            )}
            {searching && (
              <div className="flex justify-center p-4">
                <Spinner size={20} />
              </div>
            )}
            {searchResults.map((profile) => (
              <div key={profile.id} className="list-item" role="option">
                <Avatar src={profile.avatar_url} name={profile.display_name} size={36} />
                <div className="min-w-0 flex-1">
                  <p className="text-primary text-sm font-medium">{profile.display_name}</p>
                  <p className="text-muted text-xs">@{profile.username}</p>
                </div>
                <button
                  onClick={() => void sendRequest(profile.id)}
                  className="btn-primary px-3 py-1.5 text-xs"
                  disabled={!emailVerified || requestActionLoading !== null}
                  aria-label={`Send friend request to ${profile.display_name}`}
                  title={!emailVerified ? 'Verify your email to send requests' : undefined}
                >
                  <UserPlus size={14} aria-hidden="true" /> Add
                </button>
              </div>
            ))}
          </div>
        )}

        {/* Pending requests */}
        {pending.length > 0 && (
          <div className="mb-4">
            <p className="section-title mb-2">Pending requests</p>
            <div className="card overflow-hidden p-0" role="list">
              {pending.map((req) => (
                <div key={req.id} className="list-item" role="listitem">
                  <Avatar src={req.profile.avatar_url} name={req.profile.display_name} size={36} />
                  <div className="min-w-0 flex-1">
                    <p className="text-primary text-sm font-medium">{req.profile.display_name}</p>
                    <p className="text-muted text-xs">
                      {req.direction === 'received'
                        ? 'Wants to connect with you'
                        : 'Request sent — waiting for them'}
                    </p>
                  </div>
                  {req.direction === 'received' && (
                    <div className="flex gap-2">
                      <button
                        onClick={() => void respondToRequest(req.id, 'accepted')}
                        className="flex h-8 w-8 items-center justify-center rounded-full bg-[rgb(var(--color-positive)/0.1)] text-[rgb(var(--color-positive))]"
                        disabled={requestActionLoading !== null}
                        aria-label={`Accept request from ${req.profile.display_name}`}
                      >
                        <Check size={16} />
                      </button>
                      <button
                        onClick={() => void respondToRequest(req.id, 'rejected')}
                        className="flex h-8 w-8 items-center justify-center rounded-full bg-[rgb(var(--color-negative)/0.1)] text-[rgb(var(--color-negative))]"
                        disabled={requestActionLoading !== null}
                        aria-label={`Decline request from ${req.profile.display_name}`}
                      >
                        <X size={16} />
                      </button>
                    </div>
                  )}
                  {req.direction === 'sent' && (
                    <div className="flex items-center gap-2">
                      <span className="badge-neutral flex items-center gap-1 text-xs">
                        <Clock size={10} aria-hidden="true" /> Pending
                      </span>
                      <button
                        onClick={() => void respondToRequest(req.id, 'cancelled')}
                        className="btn-secondary min-h-8 px-2 text-xs"
                        disabled={requestActionLoading !== null}
                        aria-label={`Cancel request to ${req.profile.display_name}`}
                      >
                        Cancel
                      </button>
                    </div>
                  )}
                </div>
              ))}
            </div>
          </div>
        )}

        {/* Friends list */}
        {loading ? (
          <div className="flex justify-center py-8">
            <Spinner size={24} />
          </div>
        ) : loadError ? null : friends.length === 0 && pending.length === 0 ? (
          <EmptyState
            icon={Users}
            title="No friends yet"
            description="Search for someone by username, or share your invite link for them to scan"
            action={
              <div className="flex flex-col gap-2">
                <button className="btn-primary" onClick={() => setShowInviteModal(true)}>
                  <QrCode size={16} aria-hidden="true" /> Share invite link
                </button>
              </div>
            }
          />
        ) : (
          <div>
            {filteredFriends.length > 0 && (
              <div>
                <p className="section-title mb-2">
                  {searchQuery.trim()
                    ? `Matching friends (${filteredFriends.length})`
                    : `Friends (${filteredFriends.length})`}
                </p>
                <div className="card overflow-hidden p-0" role="list">
                  {filteredFriends.map((f) => (
                    <Link
                      key={f.friendRequestId}
                      to={`/friends/${f.profile.id}`}
                      className="list-item"
                      role="listitem"
                      aria-label={`${f.profile.display_name}${f.netPaise !== 0 ? `, ${f.netPaise > 0 ? 'owes you' : 'you owe'} ${formatINR(Math.abs(f.netPaise))}` : ', settled up'}`}
                    >
                      <Avatar src={f.profile.avatar_url} name={f.profile.display_name} size={36} />
                      <div className="min-w-0 flex-1">
                        <p className="text-primary text-sm font-medium">{f.profile.display_name}</p>
                        <p className="text-muted text-xs">@{f.profile.username}</p>
                      </div>
                      {f.netPaise !== 0 ? (
                        <div className="text-right">
                          <p
                            className={`text-sm font-semibold tabular-nums ${f.netPaise > 0 ? 'text-[rgb(var(--color-positive))]' : 'text-[rgb(var(--color-negative))]'}`}
                          >
                            {formatINR(Math.abs(f.netPaise))}
                          </p>
                          <p className="text-muted text-xs">
                            {f.netPaise > 0 ? 'owes you' : 'you owe'}
                          </p>
                        </div>
                      ) : (
                        <span className="text-muted text-xs">Settled</span>
                      )}
                      <ChevronRight size={16} className="text-muted" aria-hidden="true" />
                    </Link>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}
      </div>

      <Suspense
        fallback={
          <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40">
            <Spinner size={28} />
          </div>
        }
      >
        {showInviteModal && <ShareInviteModal onClose={() => setShowInviteModal(false)} />}
        {showInviteScanner && (
          <InviteQrScanner onScan={handleInviteScan} onClose={() => setShowInviteScanner(false)} />
        )}
      </Suspense>
    </div>
  );
}
