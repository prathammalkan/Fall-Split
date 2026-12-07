import { lazy, Suspense, useEffect, useState, useCallback, useRef, useMemo } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import {
  UserPlus,
  Search,
  Users,
  ChevronRight,
  ChevronDown,
  ChevronUp,
  Clock,
  Check,
  X,
  Share2,
  QrCode,
  Camera,
  Plus,
  Trash2,
  RefreshCw,
  BookUser,
} from 'lucide-react';
import { useAuth } from '../../context/AuthContext';
import { supabase, db } from '../../lib/supabase';
import {
  buildContactHashesForInput,
  matchContactHashes,
  type SuggestedFriendProfile,
} from '../../lib/contacts';
import {
  readCache,
  writeCache,
  invalidateLedgerCaches,
  CacheKey,
  SEARCH_CACHE_TTL_MS,
} from '../../lib/pageCache';
import { consumeRateLimit, formatRateLimitMessage, RATE_LIMITS } from '../../lib/rateLimiter';
import { formatINR } from '../../lib/formatINR';
import { evaluateAmountExpression } from '../../lib/money';
import { toSafeErrorMessage } from '../../lib/errorMessages';
import { Avatar } from '../../components/ui/Avatar';
import { CategoryBadge } from '../../components/ui/CategoryIcon';
import { PageHeader } from '../../components/layout/PageHeader';
import { EmptyState } from '../../components/ui/EmptyState';
import { Spinner } from '../../components/ui/Spinner';
import { ErrorMessage } from '../../components/ui/ErrorMessage';
import { SheetDialog } from '../../components/ui/SheetDialog';
import type { Profile, GuestContact, GuestExpense, GuestContactWithExpenses } from '../../types';

const ShareInviteModal = lazy(() =>
  import('../../components/ui/ShareInviteModal').then((m) => ({ default: m.ShareInviteModal }))
);
const InviteQrScanner = lazy(() =>
  import('../../components/ui/InviteQrScanner').then((m) => ({ default: m.InviteQrScanner }))
);
const ContactsImportSheet = lazy(() =>
  import('../../components/ui/ContactsImportSheet').then((m) => ({
    default: m.ContactsImportSheet,
  }))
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

export function FriendsPage({ embedded = false }: { embedded?: boolean } = {}) {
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
  const [inviteSheetTab, setInviteSheetTab] = useState<'qr' | 'scan'>('qr');
  const [inviteTargetGuest, setInviteTargetGuest] = useState<GuestContactWithExpenses | null>(null);
  const [showInviteScanner, setShowInviteScanner] = useState(false);
  const [showContactsSheet, setShowContactsSheet] = useState(false);
  const [suggestedFriends, setSuggestedFriends] = useState<SuggestedFriendProfile[]>([]);
  const searchVersion = useRef(0);

  // Guest contacts state (non-Fall-Split friends)
  const [guestContacts, setGuestContacts] = useState<GuestContact[]>([]);
  const [guestExpenses, setGuestExpenses] = useState<GuestExpense[]>([]);
  const [guestSectionOpen, setGuestSectionOpen] = useState(false);
  const [guestError, setGuestError] = useState<string | null>(null);
  const [guestActionLoading, setGuestActionLoading] = useState<string | null>(null);

  // Add guest contact dialog state
  const [showAddGuestModal, setShowAddGuestModal] = useState(false);
  const [guestName, setGuestName] = useState('');
  const [guestHint, setGuestHint] = useState('');
  const [addingGuest, setAddingGuest] = useState(false);
  const [addGuestError, setAddGuestError] = useState<string | null>(null);

  // Record guest expense dialog state
  const [expenseTargetGuest, setExpenseTargetGuest] = useState<GuestContactWithExpenses | null>(
    null
  );
  const [guestExpTitle, setGuestExpTitle] = useState('');
  const [guestExpTotal, setGuestExpTotal] = useState('');
  const [guestExpSplitMode, setGuestExpSplitMode] = useState<'half' | 'full' | 'custom'>('half');
  const [guestExpCustomShare, setGuestExpCustomShare] = useState('');
  const [guestExpPaidByOwner, setGuestExpPaidByOwner] = useState(true);
  const [addingGuestExp, setAddingGuestExp] = useState(false);
  const [guestExpError, setGuestExpError] = useState<string | null>(null);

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
    void Promise.resolve().then(() => load());
  }, [load]);

  const loadGuests = useCallback(async () => {
    if (!user) return;
    try {
      const [contactsRes, expensesRes] = await Promise.all([
        Promise.resolve(
          supabase
            .from('guest_contacts')
            .select('id, owner_id, display_name, contact_hint, claimed_by, claimed_at, created_at')
        ).catch((err: unknown) => ({ data: null, error: err })),
        Promise.resolve(
          supabase
            .from('guest_expenses')
            .select(
              'id, owner_id, guest_id, title, total_paise, guest_share_paise, paid_by_owner, expense_date, group_id, category, notes, settled_at, created_at'
            )
        ).catch((err: unknown) => ({ data: null, error: err })),
      ]);

      if (contactsRes?.error || expensesRes?.error) {
        setGuestError('Could not load guest contacts right now.');
      } else {
        setGuestError(null);
      }

      if (!contactsRes?.error && Array.isArray(contactsRes?.data)) {
        setGuestContacts(contactsRes.data as unknown as GuestContact[]);
      } else if (contactsRes?.error) {
        setGuestContacts((prev) => prev);
      } else {
        setGuestContacts([]);
      }

      if (!expensesRes?.error && Array.isArray(expensesRes?.data)) {
        setGuestExpenses(expensesRes.data as unknown as GuestExpense[]);
      } else if (!expensesRes?.error) {
        setGuestExpenses([]);
      }
    } catch {
      setGuestError('Could not load guest contacts right now.');
    }
  }, [user]);

  const loadSuggestedFriends = useCallback(async () => {
    if (!user || typeof db?.rpc !== 'function') return;
    try {
      const { data, error: sugErr } = await db.rpc('get_suggested_friends');
      if (!sugErr && Array.isArray(data)) {
        setSuggestedFriends(data as SuggestedFriendProfile[]);
      }
    } catch {
      // Non-critical suggestion read
    }
  }, [user]);

  useEffect(() => {
    void Promise.resolve().then(() => loadGuests());
    void Promise.resolve().then(() => loadSuggestedFriends());
  }, [loadGuests, loadSuggestedFriends]);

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
        let data: Profile[] | null = null;
        let searchErr: unknown = null;

        const contactHashes = await buildContactHashesForInput(trimmed).catch(() => []);
        if (contactHashes.length > 0 && typeof db?.rpc === 'function') {
          const matched = await matchContactHashes(contactHashes);
          data = matched.map((m) => ({
            id: m.id,
            username: m.username,
            display_name: m.display_name,
            avatar_url: m.avatar_url,
          })) as unknown as Profile[];
        }

        if ((!data || data.length === 0) && contactHashes.length === 0) {
          if (typeof db?.rpc === 'function') {
            const rpcRes = await db.rpc('search_discoverable_profiles', { p_prefix: trimmed });
            if (rpcRes.error) {
              searchErr = rpcRes.error;
            } else {
              data = (rpcRes.data ?? []) as unknown as Profile[];
            }
          } else {
            const cleanPrefix = trimmed.replace(/^@+/, '');
            const escapedPrefix = cleanPrefix.replace(/[\\%_]/g, '\\$&');
            const res = await supabase
              .from('discoverable_profiles')
              .select('id, username, display_name, avatar_url')
              .ilike('username', `${escapedPrefix}%`)
              .neq('id', user?.id ?? '')
              .limit(10);
            data = (res.data ?? []) as unknown as Profile[];
            searchErr = res.error;
          }
        }

        if (version !== searchVersion.current) return;
        if (searchErr) {
          setSearchResults([]);
          setSearchError('Could not search users. Check your connection and try again.');
        } else {
          const fresh = (data ?? []).filter((p) => p.id !== (user?.id ?? ''));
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
      let sendErr: unknown = null;
      if (typeof db?.rpc === 'function') {
        const res = await db.rpc('send_friend_request', { p_receiver_id: receiverId });
        sendErr = res.error;
      } else {
        const res = await db
          .from('friend_requests')
          .insert({ sender_id: user.id, receiver_id: receiverId });
        sendErr = res.error;
      }
      if (sendErr) {
        setActionError(
          toSafeErrorMessage(
            sendErr,
            'Could not send friend request. You may already have a connection with this person.'
          )
        );
        return;
      }
      setSearchQuery('');
      setSearchResults([]);
      invalidateLedgerCaches(user.id);
      void load(true);
      void loadSuggestedFriends();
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

  const handleQuickAddGuestFromSearch = async () => {
    const cleanQuery = searchQuery.trim().replace(/^@+/, '');
    if (!cleanQuery) return;
    if (typeof db?.rpc !== 'function') {
      setGuestName(cleanQuery.slice(0, 60));
      setAddGuestError(null);
      setShowAddGuestModal(true);
      return;
    }
    const looksLikeContactHint = cleanQuery.includes('@') || /^[\d+\s()-]{7,}$/.test(cleanQuery);
    if (looksLikeContactHint) {
      setGuestName('');
      setGuestHint(cleanQuery.slice(0, 100));
      setAddGuestError(null);
      setShowAddGuestModal(true);
      return;
    }
    setAddingGuest(true);
    setActionError(null);
    try {
      const { error: rpcErr } = await db.rpc('create_guest_contact', {
        p_display_name: cleanQuery.slice(0, 60),
        p_contact_hint: null,
      });
      if (rpcErr) throw rpcErr;
      setSearchQuery('');
      setSearchResults([]);
      setGuestSectionOpen(true);
      await loadGuests();
    } catch (err) {
      setActionError(toSafeErrorMessage(err, 'Could not add contact. Please try again.'));
    } finally {
      setAddingGuest(false);
    }
  };

  const showSearch = searchQuery.trim().length >= 2;
  const filteredFriends = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return friends;
    return friends.filter(
      (f) =>
        f.profile.display_name.toLowerCase().includes(q) ||
        f.profile.username.toLowerCase().includes(q)
    );
  }, [friends, searchQuery]);

  const guestsWithExpenses = useMemo<GuestContactWithExpenses[]>(() => {
    const expByGuest = new Map<string, GuestExpense[]>();
    for (const exp of guestExpenses) {
      const list = expByGuest.get(exp.guest_id) ?? [];
      list.push(exp);
      expByGuest.set(exp.guest_id, list);
    }

    return [...guestContacts]
      .filter((c) => !c.claimed_by)
      .sort((a, b) => a.display_name.localeCompare(b.display_name))
      .map((contact) => {
        const exps = [...(expByGuest.get(contact.id) ?? [])].sort(
          (a, b) =>
            b.expense_date.localeCompare(a.expense_date) || b.created_at.localeCompare(a.created_at)
        );
        let netBalancePaise = 0;
        for (const exp of exps) {
          if (exp.settled_at) continue;
          if (exp.paid_by_owner) {
            netBalancePaise += exp.guest_share_paise;
          } else {
            netBalancePaise -= exp.total_paise - exp.guest_share_paise;
          }
        }
        return {
          ...contact,
          expenses: exps,
          netBalancePaise,
        };
      });
  }, [guestContacts, guestExpenses]);

  const parsedGuestExpTotal = useMemo(
    () => (guestExpTotal.trim() ? evaluateAmountExpression(guestExpTotal) : null),
    [guestExpTotal]
  );

  const handleAddGuestContact = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmedName = guestName.trim();
    const trimmedHint = guestHint.trim();
    if (!trimmedName) {
      setAddGuestError('Enter a name for this contact.');
      return;
    }
    if (trimmedName.length > 60) {
      setAddGuestError('Name must be 60 characters or less.');
      return;
    }
    if (trimmedHint.length > 100) {
      setAddGuestError('Contact note must be 100 characters or less.');
      return;
    }
    if (typeof db?.rpc !== 'function') {
      setAddGuestError('Guest contacts are unavailable right now.');
      return;
    }

    setAddingGuest(true);
    setAddGuestError(null);
    try {
      const contactHashes = trimmedHint
        ? await buildContactHashesForInput(trimmedHint).catch(() => [])
        : [];
      const rpcPayload: {
        p_display_name: string;
        p_contact_hint: string | null;
        p_contact_hash?: string;
      } = {
        p_display_name: trimmedName,
        p_contact_hint: trimmedHint || null,
      };
      if (contactHashes[0]) {
        rpcPayload.p_contact_hash = contactHashes[0];
      }
      const { error: rpcErr } = await db.rpc('create_guest_contact', rpcPayload);
      if (rpcErr) throw rpcErr;
      setShowAddGuestModal(false);
      setGuestName('');
      setGuestHint('');
      await loadGuests();
    } catch (err) {
      setAddGuestError(toSafeErrorMessage(err, 'Could not add guest contact. Please try again.'));
    } finally {
      setAddingGuest(false);
    }
  };

  const openGuestExpenseModal = (guest: GuestContactWithExpenses) => {
    setExpenseTargetGuest(guest);
    setGuestExpTitle('');
    setGuestExpTotal('');
    setGuestExpSplitMode('half');
    setGuestExpCustomShare('');
    setGuestExpPaidByOwner(true);
    setGuestExpError(null);
  };

  const handleAddGuestExpense = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!expenseTargetGuest) return;
    const trimmedTitle = guestExpTitle.trim();
    if (!trimmedTitle) {
      setGuestExpError('Enter a description for the expense.');
      return;
    }
    const totalEval = evaluateAmountExpression(guestExpTotal);
    if (!totalEval.paise || totalEval.paise <= 0) {
      setGuestExpError(totalEval.error ?? 'Enter a valid amount greater than zero.');
      return;
    }

    let guestSharePaise: number;
    if (guestExpSplitMode === 'half') {
      guestSharePaise = Math.ceil(totalEval.paise / 2);
    } else if (guestExpSplitMode === 'full') {
      // If you paid, friend owes all of total_paise; if friend paid, their own share is 0 so you owe total_paise.
      guestSharePaise = guestExpPaidByOwner ? totalEval.paise : 0;
    } else {
      const shareEval = evaluateAmountExpression(guestExpCustomShare);
      if (shareEval.paise === null || shareEval.paise < 0) {
        setGuestExpError(shareEval.error ?? 'Enter a valid guest share amount.');
        return;
      }
      if (guestExpPaidByOwner && shareEval.paise === 0) {
        setGuestExpError('When you pay, guest share must be greater than zero.');
        return;
      }
      if (!guestExpPaidByOwner && shareEval.paise >= totalEval.paise) {
        setGuestExpError('When your friend pays, your share must be greater than zero.');
        return;
      }
      if (shareEval.paise > totalEval.paise) {
        setGuestExpError('Guest share cannot exceed the total expense amount.');
        return;
      }
      guestSharePaise = shareEval.paise;
    }

    if (typeof db?.rpc !== 'function') {
      setGuestExpError('Guest expenses are unavailable right now.');
      return;
    }

    setAddingGuestExp(true);
    setGuestExpError(null);
    try {
      const { error: rpcErr } = await db.rpc('add_guest_expense', {
        p_guest_id: expenseTargetGuest.id,
        p_title: trimmedTitle,
        p_total_paise: totalEval.paise,
        p_guest_share_paise: guestSharePaise,
        p_paid_by_owner: guestExpPaidByOwner,
      });
      if (rpcErr) throw rpcErr;
      setExpenseTargetGuest(null);
      await loadGuests();
    } catch (err) {
      setGuestExpError(
        toSafeErrorMessage(err, 'Could not record guest expense. Please try again.')
      );
    } finally {
      setAddingGuestExp(false);
    }
  };

  const handleSettleGuestExpense = async (expenseId: string) => {
    if (typeof db?.rpc !== 'function') return;
    setGuestActionLoading(expenseId);
    setGuestError(null);
    try {
      const { error: rpcErr } = await db.rpc('settle_guest_expense', {
        p_guest_expense_id: expenseId,
      });
      if (rpcErr) throw rpcErr;
      await loadGuests();
    } catch (err) {
      setGuestError(toSafeErrorMessage(err, 'Could not mark expense as settled.'));
    } finally {
      setGuestActionLoading(null);
    }
  };

  const handleDeleteGuestContact = async (guestId: string) => {
    if (typeof db?.rpc !== 'function') return;
    setGuestActionLoading(guestId);
    setGuestError(null);
    try {
      const { error: rpcErr } = await db.rpc('delete_guest_contact', {
        p_guest_id: guestId,
      });
      if (rpcErr) throw rpcErr;
      await loadGuests();
    } catch (err) {
      setGuestError(toSafeErrorMessage(err, 'Could not remove guest contact.'));
    } finally {
      setGuestActionLoading(null);
    }
  };

  return (
    <div>
      {!embedded && (
        <PageHeader
          title="Friends"
          subtitle={refreshing ? 'Refreshing…' : undefined}
          actions={
            <div className="flex items-center gap-1">
              <button
                type="button"
                onClick={() => void load(true)}
                className="btn-ghost min-h-10 rounded-full p-2"
                aria-label="Refresh friends"
                disabled={refreshing}
              >
                <RefreshCw size={18} className={refreshing ? 'animate-spin' : ''} />
              </button>
              <button
                onClick={() => setShowInviteScanner(true)}
                className="btn-ghost min-h-10 rounded-full p-2"
                aria-label="Scan invitation QR code"
              >
                <Camera size={20} />
              </button>
              <button
                onClick={() => setShowInviteModal(true)}
                className="btn-ghost min-h-10 rounded-full p-2"
                aria-label="Invite friends via QR code or link"
              >
                <Share2 size={20} />
              </button>
            </div>
          }
        />
      )}
      <div className={embedded ? 'space-y-0' : 'page-content pt-4'}>
        {actionError && <ErrorMessage message={actionError} />}
        {loadError && <ErrorMessage message={loadError} retry={() => void load(true)} />}

        {/* Unified Splitwise-style Spotlight Search */}
        <div className="mb-4">
          <div className="relative">
            <Search
              size={16}
              className="text-muted pointer-events-none absolute top-1/2 left-3.5 -translate-y-1/2"
              aria-hidden="true"
            />
            <input
              type="search"
              value={searchQuery}
              onChange={(e) => {
                const nextVal = e.target.value;
                setSearchQuery(nextVal);
                if (nextVal.trim().length < 2) {
                  setSearchResults([]);
                  setSearchError(null);
                }
              }}
              placeholder="Name, @handle or phone"
              className="input pr-9 pl-10"
              autoComplete="off"
              aria-label="Search users by name or username"
            />
            {searching ? (
              <div className="absolute top-1/2 right-3 -translate-y-1/2">
                <Spinner size={16} />
              </div>
            ) : (
              searchQuery && (
                <button
                  type="button"
                  onClick={() => {
                    setSearchQuery('');
                    setSearchResults([]);
                    setSearchError(null);
                  }}
                  className="text-muted hover:text-primary absolute top-1/2 right-2.5 -translate-y-1/2 rounded-full p-1"
                  aria-label="Clear search"
                >
                  <X size={14} />
                </button>
              )
            )}
          </div>
          <div className="mt-2.5 grid grid-cols-3 gap-2">
            <button
              type="button"
              onClick={() => setShowContactsSheet(true)}
              className="btn-secondary min-h-8 justify-center gap-1.5 rounded-full px-2 py-1.5 text-xs whitespace-nowrap"
            >
              <BookUser size={13} className="text-accent-label flex-shrink-0" aria-hidden="true" />
              Contacts
            </button>
            <button
              type="button"
              onClick={() => {
                setInviteTargetGuest(null);
                setInviteSheetTab('qr');
                setShowInviteModal(true);
              }}
              className="btn-secondary min-h-8 justify-center gap-1.5 rounded-full px-2 py-1.5 text-xs whitespace-nowrap"
            >
              <QrCode size={13} className="flex-shrink-0" aria-hidden="true" />
              QR &amp; Scan
            </button>
            <button
              type="button"
              onClick={() => {
                setAddGuestError(null);
                setShowAddGuestModal(true);
              }}
              className="btn-secondary min-h-8 justify-center gap-1.5 rounded-full px-2 py-1.5 text-xs whitespace-nowrap"
            >
              <UserPlus size={13} className="flex-shrink-0" aria-hidden="true" />
              Off-app
            </button>
          </div>
        </div>

        {/* Search results + 1-tap instant fallback */}
        {showSearch && (
          <div className="card mb-4 overflow-hidden p-0" aria-label="Search results">
            <p className="sr-only" aria-live="polite">
              {searching
                ? 'Searching users'
                : `${searchResults.length} user${searchResults.length === 1 ? '' : 's'} found`}
            </p>
            {searchError && <ErrorMessage message={searchError} />}
            {searchResults.length === 0 && !searching && !searchError && (
              <div className="space-y-3 p-4 text-center">
                <p className="text-secondary text-sm font-medium">
                  No Fall Split profile matched &ldquo;{searchQuery.trim()}&rdquo;
                </p>
                <p className="text-muted text-xs">
                  Add them off-app right now to split expenses immediately, or share an invite link.
                </p>
                <div className="flex flex-wrap justify-center gap-2">
                  <button
                    type="button"
                    disabled={addingGuest}
                    onClick={() => void handleQuickAddGuestFromSearch()}
                    className="btn-primary min-h-9 px-3.5 py-1.5 text-xs"
                  >
                    <UserPlus size={14} aria-hidden="true" />
                    {addingGuest ? 'Adding…' : `Add "${searchQuery.trim().slice(0, 24)}" off-app`}
                  </button>
                  <button
                    type="button"
                    onClick={() => setShowInviteModal(true)}
                    className="btn-secondary min-h-9 px-3.5 py-1.5 text-xs"
                  >
                    <QrCode size={14} aria-hidden="true" />
                    Invite via link
                  </button>
                </div>
              </div>
            )}
            {searching && (
              <div className="flex justify-center p-4">
                <Spinner size={20} />
              </div>
            )}
            <ul className="divide-y divide-[rgb(var(--color-border))]">
              {searchResults.map((profile) => {
                const alreadyFriend = friends.some((f) => f.profile.id === profile.id);
                const pendingReq = pending.find((p) => p.profile.id === profile.id);
                return (
                  <li key={profile.id} className="fs-list-item">
                    <Avatar src={profile.avatar_url} name={profile.display_name} size={36} />
                    <div className="min-w-0 flex-1">
                      <p className="text-primary truncate text-sm font-medium">{profile.display_name}</p>
                      <p className="text-muted truncate text-xs">@{profile.username}</p>
                    </div>
                    {alreadyFriend ? (
                      <Link
                        to={`/friends/${profile.id}`}
                        className="chip text-xs font-semibold text-[rgb(var(--color-positive))]"
                      >
                        Connected
                      </Link>
                    ) : pendingReq ? (
                      <span className="badge-neutral text-xs">
                        {pendingReq.direction === 'received' ? 'Needs reply' : 'Requested'}
                      </span>
                    ) : (
                      <button
                        type="button"
                        onClick={() => void sendRequest(profile.id)}
                        className="btn-primary px-3 py-1.5 text-xs"
                        disabled={!emailVerified || requestActionLoading !== null}
                        aria-label={`Send friend request to ${profile.display_name}`}
                        title={!emailVerified ? 'Verify your email to send requests' : undefined}
                      >
                        <UserPlus size={14} aria-hidden="true" /> Add
                      </button>
                    )}
                  </li>
                );
              })}
            </ul>
            {searchResults.length > 0 && !searching && (
              <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--surface-glass-border)] bg-[rgb(var(--color-bg-tertiary)/0.4)] px-4 py-2.5">
                <span className="text-muted text-xs">Don&apos;t see them?</span>
                <div className="flex items-center gap-3">
                  <button
                    type="button"
                    disabled={addingGuest}
                    onClick={() => void handleQuickAddGuestFromSearch()}
                    className="accent text-xs font-semibold hover:underline"
                  >
                    + Add off-app
                  </button>
                  <button
                    type="button"
                    onClick={() => setShowInviteModal(true)}
                    className="text-secondary text-xs font-medium hover:underline"
                  >
                    Share invite
                  </button>
                </div>
              </div>
            )}
          </div>
        )}

        {/* Group co-splitters quick connect */}
        {!showSearch && suggestedFriends.length > 0 && (
          <div className="mb-4">
            <p className="section-title mb-2">In your groups</p>
            <div className="card overflow-hidden p-0" role="list" aria-label="Suggested friends">
              {suggestedFriends.map((sug) => (
                <div key={sug.id} className="fs-list-item" role="listitem">
                  <Avatar src={sug.avatar_url} name={sug.display_name} size={36} />
                  <div className="min-w-0 flex-1">
                    <p className="text-primary truncate text-sm font-medium">{sug.display_name}</p>
                    <p className="text-muted truncate text-xs">
                      @{sug.username} · {sug.shared_groups_count}{' '}
                      {sug.shared_groups_count === 1 ? 'shared group' : 'shared groups'}
                    </p>
                  </div>
                  {sug.pending_direction ? (
                    <span className="badge-neutral text-xs">
                      {sug.pending_direction === 'received' ? 'Needs reply' : 'Requested'}
                    </span>
                  ) : (
                    <button
                      type="button"
                      onClick={() => void sendRequest(sug.id)}
                      disabled={!emailVerified || requestActionLoading !== null}
                      className="btn-primary min-h-8 rounded-full px-3 py-1 text-xs"
                      aria-label={`Add suggested friend ${sug.display_name}`}
                    >
                      <UserPlus size={13} aria-hidden="true" /> Add
                    </button>
                  )}
                </div>
              ))}
            </div>
          </div>
        )}

        {/* Pending requests */}
        {pending.length > 0 && (
          <div className="mb-4">
            <p className="section-title mb-2">Pending requests</p>
            <div className="card overflow-hidden p-0" role="list">
              {pending.map((req) => (
                <div key={req.id} className="fs-list-item" role="listitem">
                  <Avatar src={req.profile.avatar_url} name={req.profile.display_name} size={36} />
                  <div className="min-w-0 flex-1">
                    <p className="text-primary truncate text-sm font-medium">{req.profile.display_name}</p>
                    <p className="text-muted truncate text-xs">
                      {req.direction === 'received'
                        ? 'Wants to connect with you'
                        : 'Request sent — waiting for them'}
                    </p>
                  </div>
                  {req.direction === 'received' && (
                    <div className="flex flex-shrink-0 gap-2">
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
                    <div className="flex flex-shrink-0 items-center gap-2">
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
            description="Search by name or @username above, share an invite link, or add an off-app contact"
            action={
              <div className="flex flex-wrap justify-center gap-2">
                <button
                  type="button"
                  className="btn-primary rounded-full px-4 text-xs"
                  onClick={() => setShowInviteModal(true)}
                >
                  <QrCode size={15} aria-hidden="true" /> Share invite link
                </button>
                <button
                  type="button"
                  className="btn-secondary rounded-full px-4 text-xs"
                  onClick={() => {
                    setAddGuestError(null);
                    setShowAddGuestModal(true);
                  }}
                >
                  <UserPlus size={15} aria-hidden="true" /> Add off-app friend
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
                      className="fs-list-item"
                      role="listitem"
                      aria-label={`${f.profile.display_name}${f.netPaise !== 0 ? `, ${f.netPaise > 0 ? 'owes you' : 'you owe'} ${formatINR(Math.abs(f.netPaise))}` : ', settled up'}`}
                    >
                      <Avatar src={f.profile.avatar_url} name={f.profile.display_name} size={36} />
                      <div className="min-w-0 flex-1">
                        <p className="text-primary truncate text-sm font-medium">{f.profile.display_name}</p>
                        <p className="text-muted truncate text-xs">@{f.profile.username}</p>
                      </div>
                      {f.netPaise !== 0 ? (
                        <div className="flex-shrink-0 text-right">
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

        {/* Off-app / Guest Contacts */}
        {!loading && !loadError && (
          <section className="mt-6 space-y-3" aria-label="Off-app friends">
            <div className="flex items-center justify-between gap-2 px-0.5">
              <button
                type="button"
                onClick={() => setGuestSectionOpen((prev) => !prev)}
                aria-expanded={guestSectionOpen}
                className="flex min-w-0 items-center gap-2 text-left"
              >
                <span className="text-primary text-[13px] font-semibold">Off-app friends</span>
                <span className="badge-neutral px-2 py-0.5 text-[11px] font-semibold tabular-nums">
                  {guestsWithExpenses.length}
                </span>
                {guestSectionOpen ? (
                  <ChevronUp size={15} className="text-muted" aria-hidden="true" />
                ) : (
                  <ChevronDown size={15} className="text-muted" aria-hidden="true" />
                )}
              </button>
              <button
                type="button"
                onClick={() => {
                  setAddGuestError(null);
                  setShowAddGuestModal(true);
                }}
                className="btn-secondary inline-flex min-h-8 flex-shrink-0 items-center gap-1 rounded-full px-3 py-1 text-xs font-medium whitespace-nowrap"
              >
                <UserPlus size={13} aria-hidden="true" />
                Add guest
              </button>
            </div>

            {guestSectionOpen && (
              <div className="space-y-3">
                {guestError && <ErrorMessage message={guestError} />}

                {guestsWithExpenses.length === 0 ? (
                  <div className="card space-y-2 text-center">
                    <p className="text-secondary text-sm font-medium">No guest contacts yet</p>
                    <p className="text-muted text-xs">
                      Track shared expenses with friends who haven&apos;t joined Fall Split yet.
                    </p>
                  </div>
                ) : (
                  guestsWithExpenses.map((guest) => {
                    const unsettledExpenses = guest.expenses.filter((e) => !e.settled_at);
                    const isDeleting = guestActionLoading === guest.id;
                    return (
                      <div key={guest.id} className="card space-y-3">
                        <div className="flex items-start justify-between gap-2">
                          <div className="flex min-w-0 items-center gap-2.5">
                            <Avatar name={guest.display_name} size={36} />
                            <div className="min-w-0">
                              <p className="text-primary truncate text-sm font-semibold">
                                {guest.display_name}
                              </p>
                              {guest.contact_hint && (
                                <p className="text-muted truncate text-xs">{guest.contact_hint}</p>
                              )}
                            </div>
                          </div>
                          <div className="flex-shrink-0 text-right">
                            {guest.netBalancePaise !== 0 ? (
                              <>
                                <p
                                  className={`text-sm font-semibold tabular-nums ${
                                    guest.netBalancePaise > 0
                                      ? 'text-[rgb(var(--color-positive))]'
                                      : 'text-[rgb(var(--color-negative))]'
                                  }`}
                                >
                                  {formatINR(Math.abs(guest.netBalancePaise))}
                                </p>
                                <p className="text-muted text-[11px]">
                                  {guest.netBalancePaise > 0 ? 'owes you' : 'you owe'}
                                </p>
                              </>
                            ) : (
                              <span className="text-muted text-xs">Settled</span>
                            )}
                          </div>
                        </div>

                        {unsettledExpenses.length > 0 && (
                          <div className="space-y-1.5 border-t border-[rgb(var(--color-border))] pt-2.5">
                            {unsettledExpenses.map((exp) => {
                              const isSettlingExp = guestActionLoading === exp.id;
                              const impactPaise = exp.paid_by_owner
                                ? exp.guest_share_paise
                                : exp.total_paise - exp.guest_share_paise;
                              return (
                                <div
                                  key={exp.id}
                                  className="bg-tertiary flex items-center justify-between gap-2 rounded-xl px-3 py-2 text-xs"
                                >
                                  <div className="flex min-w-0 items-center gap-2.5">
                                    <CategoryBadge size={30} />
                                    <div className="min-w-0">
                                      <p className="text-primary truncate font-medium">
                                        {exp.title}
                                      </p>
                                      <p className="text-muted text-[11px] tabular-nums">
                                        Total {formatINR(exp.total_paise)} ·{' '}
                                        {exp.paid_by_owner
                                          ? `owes ${formatINR(impactPaise)}`
                                          : `you owe ${formatINR(impactPaise)}`}
                                      </p>
                                    </div>
                                  </div>
                                  <button
                                    type="button"
                                    disabled={isSettlingExp}
                                    onClick={() => void handleSettleGuestExpense(exp.id)}
                                    className="btn-secondary min-h-7 flex-shrink-0 px-2.5 py-1 text-[11px]"
                                  >
                                    {isSettlingExp ? 'Settling…' : 'Mark settled'}
                                  </button>
                                </div>
                              );
                            })}
                          </div>
                        )}

                        <div className="flex flex-wrap items-center gap-2 pt-1">
                          <button
                            type="button"
                            onClick={() => openGuestExpenseModal(guest)}
                            className="btn-primary min-h-8 px-3 py-1 text-xs"
                          >
                            <Plus size={13} aria-hidden="true" />
                            Add expense
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              setInviteTargetGuest(guest);
                              setInviteSheetTab('qr');
                              setShowInviteModal(true);
                            }}
                            className="btn-secondary min-h-8 px-3 py-1 text-xs"
                          >
                            <Share2 size={13} aria-hidden="true" />
                            Invite to Fall Split
                          </button>
                          <button
                            type="button"
                            disabled={isDeleting}
                            onClick={() => void handleDeleteGuestContact(guest.id)}
                            aria-label={`Remove ${guest.display_name}`}
                            className="btn-ghost ml-auto min-h-8 px-2.5 py-1 text-xs text-[rgb(var(--color-negative))]"
                          >
                            <Trash2 size={13} aria-hidden="true" />
                            {isDeleting ? 'Removing…' : 'Remove'}
                          </button>
                        </div>
                      </div>
                    );
                  })
                )}
              </div>
            )}
          </section>
        )}
      </div>

      {/* Add Guest Contact Dialog */}
      {showAddGuestModal && (
        <SheetDialog
          title="Add guest contact"
          onClose={() => !addingGuest && setShowAddGuestModal(false)}
        >
          <form onSubmit={(e) => void handleAddGuestContact(e)} className="space-y-4 p-5">
            <div className="flex items-start justify-between gap-3">
              <div>
                <h2 className="text-primary text-lg font-semibold">Add guest contact</h2>
                <p className="text-muted text-xs">
                  Track balances for someone who isn&apos;t on Fall Split yet.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setShowAddGuestModal(false)}
                disabled={addingGuest}
                className="btn-ghost rounded-full p-1.5"
                aria-label="Close add guest dialog"
              >
                <X size={18} />
              </button>
            </div>

            <div className="space-y-3">
              <div>
                <label
                  htmlFor="guest-contact-name"
                  className="text-secondary mb-1 block text-xs font-medium"
                >
                  Name
                </label>
                <input
                  id="guest-contact-name"
                  type="text"
                  value={guestName}
                  onChange={(e) => setGuestName(e.target.value)}
                  placeholder="e.g. Rohan Sharma"
                  maxLength={60}
                  className="input"
                  aria-label="Guest name"
                  required
                />
              </div>

              <div>
                <label
                  htmlFor="guest-contact-hint"
                  className="text-secondary mb-1 block text-xs font-medium"
                >
                  Phone or note (optional)
                </label>
                <input
                  id="guest-contact-hint"
                  type="text"
                  value={guestHint}
                  onChange={(e) => setGuestHint(e.target.value)}
                  placeholder="e.g. Roommate or +91 98..."
                  maxLength={100}
                  className="input"
                  aria-label="Phone or note"
                />
              </div>
            </div>

            {addGuestError && <ErrorMessage message={addGuestError} />}

            <div className="flex gap-2">
              <button
                type="button"
                onClick={() => setShowAddGuestModal(false)}
                disabled={addingGuest}
                className="btn-secondary flex-1"
              >
                Cancel
              </button>
              <button type="submit" disabled={addingGuest} className="btn-primary flex-1">
                {addingGuest ? 'Adding…' : 'Save guest'}
              </button>
            </div>
          </form>
        </SheetDialog>
      )}

      {/* Record Quick Guest Expense Dialog */}
      {expenseTargetGuest && (
        <SheetDialog
          title={`Add expense with ${expenseTargetGuest.display_name}`}
          onClose={() => !addingGuestExp && setExpenseTargetGuest(null)}
        >
          <form onSubmit={(e) => void handleAddGuestExpense(e)} className="space-y-4 p-5">
            <div className="flex items-start justify-between gap-3">
              <div>
                <h2 className="text-primary text-lg font-semibold">
                  Expense with {expenseTargetGuest.display_name}
                </h2>
                <p className="text-muted text-xs">
                  Recorded privately for your guest ledger until they join.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setExpenseTargetGuest(null)}
                disabled={addingGuestExp}
                className="btn-ghost rounded-full p-1.5"
                aria-label="Close guest expense dialog"
              >
                <X size={18} />
              </button>
            </div>

            <div className="space-y-3">
              <div>
                <label
                  htmlFor="guest-exp-title"
                  className="text-secondary mb-1 block text-xs font-medium"
                >
                  Description
                </label>
                <input
                  id="guest-exp-title"
                  type="text"
                  value={guestExpTitle}
                  onChange={(e) => setGuestExpTitle(e.target.value)}
                  placeholder="e.g. Airport cab"
                  maxLength={120}
                  className="input"
                  aria-label="Expense description"
                  required
                />
              </div>

              <div>
                <label
                  htmlFor="guest-exp-total"
                  className="text-secondary mb-1 block text-xs font-medium"
                >
                  Total amount (INR)
                </label>
                <div className="relative">
                  <span className="text-muted absolute top-1/2 left-3 -translate-y-1/2">₹</span>
                  <input
                    id="guest-exp-total"
                    type="text"
                    inputMode="decimal"
                    value={guestExpTotal}
                    onChange={(e) => setGuestExpTotal(e.target.value)}
                    placeholder="e.g. 500 or 250+250"
                    className="input pl-7"
                    aria-label="Total amount in rupees"
                    required
                  />
                </div>
                {parsedGuestExpTotal?.isExpression && parsedGuestExpTotal.paise !== null && (
                  <p className="text-muted mt-1 text-xs tabular-nums">
                    = {formatINR(parsedGuestExpTotal.paise)}
                  </p>
                )}
              </div>

              <div>
                <p className="text-secondary mb-1.5 text-xs font-medium">Paid by</p>
                <div className="flex gap-2">
                  <button
                    type="button"
                    onClick={() => setGuestExpPaidByOwner(true)}
                    className={`chip flex-1 cursor-pointer justify-center py-2 ${
                      guestExpPaidByOwner
                        ? 'border-[rgb(var(--color-accent))] bg-[rgb(var(--color-accent)/0.12)] text-[rgb(var(--color-accent))]'
                        : ''
                    }`}
                  >
                    You paid
                  </button>
                  <button
                    type="button"
                    onClick={() => setGuestExpPaidByOwner(false)}
                    className={`chip flex-1 cursor-pointer justify-center py-2 ${
                      !guestExpPaidByOwner
                        ? 'border-[rgb(var(--color-accent))] bg-[rgb(var(--color-accent)/0.12)] text-[rgb(var(--color-accent))]'
                        : ''
                    }`}
                  >
                    {expenseTargetGuest.display_name} paid
                  </button>
                </div>
              </div>

              <div>
                <p className="text-secondary mb-1.5 text-xs font-medium">
                  {expenseTargetGuest.display_name}&apos;s share
                </p>
                <div className="flex gap-2">
                  <button
                    type="button"
                    onClick={() => setGuestExpSplitMode('half')}
                    className={`chip flex-1 cursor-pointer justify-center py-1.5 ${
                      guestExpSplitMode === 'half'
                        ? 'border-[rgb(var(--color-accent))] bg-[rgb(var(--color-accent)/0.12)] text-[rgb(var(--color-accent))]'
                        : ''
                    }`}
                  >
                    50 / 50
                  </button>
                  <button
                    type="button"
                    onClick={() => setGuestExpSplitMode('full')}
                    className={`chip flex-1 cursor-pointer justify-center py-1.5 ${
                      guestExpSplitMode === 'full'
                        ? 'border-[rgb(var(--color-accent))] bg-[rgb(var(--color-accent)/0.12)] text-[rgb(var(--color-accent))]'
                        : ''
                    }`}
                  >
                    Full amount
                  </button>
                  <button
                    type="button"
                    onClick={() => setGuestExpSplitMode('custom')}
                    className={`chip flex-1 cursor-pointer justify-center py-1.5 ${
                      guestExpSplitMode === 'custom'
                        ? 'border-[rgb(var(--color-accent))] bg-[rgb(var(--color-accent)/0.12)] text-[rgb(var(--color-accent))]'
                        : ''
                    }`}
                  >
                    Custom
                  </button>
                </div>
                <p className="text-muted mt-1.5 text-[11px]">
                  {guestExpSplitMode === 'half'
                    ? 'Split 50 / 50 evenly'
                    : guestExpSplitMode === 'full'
                      ? guestExpPaidByOwner
                        ? `${expenseTargetGuest.display_name} owes 100% of this bill`
                        : `You owe ${expenseTargetGuest.display_name} 100% of this bill`
                      : `Enter ${expenseTargetGuest.display_name}'s exact share`}
                </p>

                {guestExpSplitMode === 'custom' && (
                  <div className="relative mt-2">
                    <span className="text-muted absolute top-1/2 left-3 -translate-y-1/2">₹</span>
                    <input
                      type="text"
                      inputMode="decimal"
                      value={guestExpCustomShare}
                      onChange={(e) => setGuestExpCustomShare(e.target.value)}
                      placeholder="Guest share amount"
                      className="input pl-7"
                      aria-label="Guest share amount in rupees"
                      required
                    />
                  </div>
                )}
              </div>
            </div>

            {guestExpError && <ErrorMessage message={guestExpError} />}

            <div className="flex gap-2">
              <button
                type="button"
                onClick={() => setExpenseTargetGuest(null)}
                disabled={addingGuestExp}
                className="btn-secondary flex-1"
              >
                Cancel
              </button>
              <button type="submit" disabled={addingGuestExp} className="btn-primary flex-1">
                {addingGuestExp ? 'Saving…' : 'Save expense'}
              </button>
            </div>
          </form>
        </SheetDialog>
      )}

      <Suspense
        fallback={
          <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40">
            <Spinner size={28} />
          </div>
        }
      >
        {showInviteModal && (
          <ShareInviteModal
            initialTab={inviteSheetTab}
            targetGuestId={inviteTargetGuest?.id}
            targetGuestName={inviteTargetGuest?.display_name}
            targetGuestHint={inviteTargetGuest?.contact_hint ?? null}
            onScanToken={handleInviteScan}
            onClose={() => {
              setShowInviteModal(false);
              setInviteTargetGuest(null);
            }}
          />
        )}
        {showInviteScanner && (
          <InviteQrScanner onScan={handleInviteScan} onClose={() => setShowInviteScanner(false)} />
        )}
        {showContactsSheet && (
          <ContactsImportSheet
            open={showContactsSheet}
            onClose={() => setShowContactsSheet(false)}
            existingFriendIds={new Set(friends.map((f) => f.profile.id))}
            existingGuestNames={new Set(guestContacts.filter((g) => !g.claimed_by).map((g) => g.display_name.toLowerCase()))}
            onFriendUpdated={() => {
              void load(true);
              void loadGuests();
              void loadSuggestedFriends();
            }}
          />
        )}
      </Suspense>
    </div>
  );
}
