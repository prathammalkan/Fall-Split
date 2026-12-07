import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Check,
  Clock,
  MessageCircle,
  Search,
  Sparkles,
  UserPlus,
  Users,
  X,
} from 'lucide-react';
import { useAuth } from '../../context/AuthContext';
import { db } from '../../lib/supabase';
import { getInviteUrl } from '../../lib/inviteUrl';
import {
  getConfiguredInviteOrigin,
  getPublicAppOrigin,
  isNativePlatform,
  openNativeAppSettings,
  shareLinkOrText,
} from '../../lib/platform';
import { toSafeErrorMessage } from '../../lib/errorMessages';
import {
  buildContactHashesForInput,
  buildWhatsAppUrl,
  matchContactHashes,
  pickDeviceContacts,
  type DeviceContactEntry,
  type MatchedContactProfile,
} from '../../lib/contacts';
import { SheetDialog } from './SheetDialog';
import { Avatar } from './Avatar';
import { ErrorMessage } from './ErrorMessage';
import { Spinner } from './Spinner';

export interface GuestSelectionResult {
  id: string;
  display_name: string;
  contact_hint: string | null;
}

interface ContactsImportSheetProps {
  open: boolean;
  onClose: () => void;
  existingFriendIds?: Set<string>;
  existingGuestNames?: Set<string>;
  onFriendUpdated?: () => void;
  onFriendConnected?: (profile: {
    id: string;
    username: string;
    display_name: string;
    avatar_url: string | null;
  }) => void;
  onGuestCreatedOrSelected?: (guest: GuestSelectionResult) => void;
}

export function ContactsImportSheet({
  open,
  onClose,
  existingFriendIds,
  existingGuestNames,
  onFriendUpdated,
  onFriendConnected,
  onGuestCreatedOrSelected,
}: ContactsImportSheetProps) {
  const { user } = useAuth();
  const [loading, setLoading] = useState(false);
  const [unsupported, setUnsupported] = useState(false);
  const [permissionDenied, setPermissionDenied] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [deviceContacts, setDeviceContacts] = useState<DeviceContactEntry[]>([]);
  const [matchedUsers, setMatchedUsers] = useState<MatchedContactProfile[]>([]);
  const [filterText, setFilterText] = useState('');
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [sentIds, setSentIds] = useState<Set<string>>(new Set());
  const [addedGuestKeys, setAddedGuestKeys] = useState<Set<string>>(new Set());

  // Desktop/manual fallback lookup by phone or email
  const [manualName, setManualName] = useState('');
  const [manualContact, setManualContact] = useState('');
  const [manualChecking, setManualChecking] = useState(false);
  const [manualMatch, setManualMatch] = useState<MatchedContactProfile | null>(null);

  const loadFromPhonebook = useCallback(async () => {
    setLoading(true);
    setError(null);
    setUnsupported(false);
    setPermissionDenied(false);
    try {
      const picked = await pickDeviceContacts();
      if (!picked.supported) {
        setUnsupported(true);
        return;
      }
      if (picked.permissionDenied) {
        setPermissionDenied(true);
        setError(picked.error ?? 'Contacts permission denied.');
        return;
      }
      if (picked.error) {
        setError(picked.error);
        return;
      }

      setDeviceContacts(picked.contacts);
      const allHashes = Array.from(new Set(picked.contacts.flatMap((c) => c.hashes)));
      if (allHashes.length > 0) {
        const matches = await matchContactHashes(allHashes);
        setMatchedUsers(matches);
      } else {
        setMatchedUsers([]);
      }
    } catch (err) {
      setError(toSafeErrorMessage(err, 'Could not scan phone contacts.'));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!open) return;
    setFilterText('');
    setManualMatch(null);
    void loadFromPhonebook();
  }, [open, loadFromPhonebook]);

  const matchedHashSet = useMemo(
    () => new Set(matchedUsers.map((m) => m.matched_hash.toLowerCase())),
    [matchedUsers]
  );

  const filteredMatches = useMemo(() => {
    const q = filterText.trim().toLowerCase();
    return matchedUsers.filter(
      (m) =>
        !q ||
        m.display_name.toLowerCase().includes(q) ||
        m.username.toLowerCase().includes(q)
    );
  }, [filterText, matchedUsers]);

  const filteredInvitables = useMemo(() => {
    const q = filterText.trim().toLowerCase();
    return deviceContacts
      .filter((c) => !c.hashes.some((h) => matchedHashSet.has(h.toLowerCase())))
      .filter(
        (c) =>
          !q ||
          c.displayName.toLowerCase().includes(q) ||
          (c.contactHint ?? '').toLowerCase().includes(q)
      )
      .slice(0, 60);
  }, [deviceContacts, filterText, matchedHashSet]);

  const handleAddMatchedFriend = async (profile: MatchedContactProfile) => {
    if (!user) return;
    setBusyKey(profile.id);
    setError(null);
    try {
      if (typeof db?.rpc === 'function') {
        const { error: rpcErr } = await db.rpc('send_friend_request', {
          p_receiver_id: profile.id,
        });
        if (rpcErr) throw rpcErr;
      }
      setSentIds((prev) => new Set(prev).add(profile.id));
      onFriendUpdated?.();
      onFriendConnected?.({
        id: profile.id,
        username: profile.username,
        display_name: profile.display_name,
        avatar_url: profile.avatar_url,
      });
    } catch (err) {
      setError(toSafeErrorMessage(err, 'Could not connect with this contact.'));
    } finally {
      setBusyKey(null);
    }
  };

  const handleAddOffAppFromContact = async (entry: DeviceContactEntry) => {
    if (!user || typeof db?.rpc !== 'function') return;
    setBusyKey(entry.key);
    setError(null);
    try {
      const payload: {
        p_display_name: string;
        p_contact_hint?: string | null;
        p_contact_hash?: string | null;
      } = {
        p_display_name: entry.displayName,
        p_contact_hint: entry.contactHint,
      };
      if (entry.hashes[0]) {
        payload.p_contact_hash = entry.hashes[0];
      }
      const { data: guestId, error: rpcErr } = await db.rpc('create_guest_contact', payload);
      if (rpcErr || !guestId) throw rpcErr ?? new Error('Missing guest id');
      setAddedGuestKeys((prev) => new Set(prev).add(entry.key));
      onFriendUpdated?.();
      onGuestCreatedOrSelected?.({
        id: guestId,
        display_name: entry.displayName,
        contact_hint: entry.contactHint,
      });
    } catch (err) {
      setError(toSafeErrorMessage(err, 'Could not add contact.'));
    } finally {
      setBusyKey(null);
    }
  };

  const handleInviteOffAppContact = async (entry: DeviceContactEntry) => {
    if (!user || typeof db?.rpc !== 'function') return;
    setBusyKey(`wa-${entry.key}`);
    setError(null);
    try {
      const payload: {
        p_display_name: string;
        p_contact_hint?: string | null;
        p_contact_hash?: string | null;
      } = {
        p_display_name: entry.displayName,
        p_contact_hint: entry.contactHint,
      };
      if (entry.hashes[0]) {
        payload.p_contact_hash = entry.hashes[0];
      }
      const { data: guestId, error: gErr } = await db.rpc('create_guest_contact', payload);
      if (gErr || !guestId) throw gErr ?? new Error('Could not prepare guest invite');
      const { data: token, error: tErr } = await db.rpc('get_or_create_invite_token', {
        p_type: 'friend',
        p_target_id: null,
        p_target_guest_id: guestId,
        p_force_new: false,
      });
      if (tErr || !token) throw tErr ?? new Error('Could not create invite link');
      const url = getInviteUrl(
        token,
        getConfiguredInviteOrigin(),
        getPublicAppOrigin(),
        import.meta.env.PROD
      );
      setAddedGuestKeys((prev) => new Set(prev).add(entry.key));
      onFriendUpdated?.();
      const message = `Hey ${entry.displayName}, add me on Fall Split so we can split bills in 1 tap:`;
      if (entry.primaryPhone) {
        window.open(buildWhatsAppUrl(`${message} ${url}`, entry.primaryPhone), '_blank', 'noopener,noreferrer');
      } else {
        await shareLinkOrText({ title: 'Fall Split invite', text: message, url });
      }
    } catch (err) {
      setError(toSafeErrorMessage(err, 'Could not start WhatsApp invite.'));
    } finally {
      setBusyKey(null);
    }
  };

  const handleManualLookupAndAdd = async (e: React.FormEvent) => {
    e.preventDefault();
    const rawContact = manualContact.trim();
    const rawName = manualName.trim();
    if (!rawContact && !rawName) return;

    setManualChecking(true);
    setError(null);
    setManualMatch(null);
    try {
      const hashes = rawContact ? await buildContactHashesForInput(rawContact) : [];
      if (hashes.length > 0) {
        const found = await matchContactHashes(hashes);
        if (found.length > 0) {
          setManualMatch(found[0]);
          return;
        }
      }
      const displayName = (rawName || rawContact).slice(0, 60);
      await handleAddOffAppFromContact({
        key: `manual-${displayName}`,
        displayName,
        primaryPhone: rawContact && !rawContact.includes('@') ? rawContact : null,
        primaryEmail: rawContact.includes('@') ? rawContact : null,
        contactHint: rawContact || null,
        hashes,
      });
      setManualName('');
      setManualContact('');
    } catch (err) {
      setError(toSafeErrorMessage(err, 'Could not match or add contact.'));
    } finally {
      setManualChecking(false);
    }
  };

  if (!open) return null;

  return (
    <SheetDialog title="Find from contacts" onClose={onClose}>
      <div className="space-y-4 p-5">
        <div className="flex items-start justify-between gap-3">
          <div>
            <p className="text-accent-label text-[11px] font-semibold tracking-[0.08em] uppercase">
              PHONEBOOK SYNC
            </p>
            <h2 className="text-primary text-lg font-bold tracking-tight">Find from contacts</h2>
            <p className="text-muted text-xs">
              Matches phone numbers &amp; emails privately using one-way hashes.
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="btn-ghost -mt-1 -mr-1 h-9 min-h-9 w-9 min-w-9 rounded-full p-0"
            aria-label="Close contacts sheet"
          >
            <X size={18} />
          </button>
        </div>

        {error && <ErrorMessage message={error} />}

        {permissionDenied && (
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              onClick={() => void loadFromPhonebook()}
              className="btn-primary min-w-0 flex-1 text-xs"
            >
              Allow Contacts
            </button>
            {isNativePlatform() && (
              <button
                type="button"
                onClick={() => void openNativeAppSettings()}
                className="btn-secondary min-w-0 flex-1 text-xs"
              >
                Open App Settings
              </button>
            )}
          </div>
        )}

        {loading && (
          <div className="flex flex-col items-center justify-center gap-2 py-8">
            <Spinner size={26} />
            <p className="text-muted text-xs">Scanning phonebook securely…</p>
          </div>
        )}

        {!loading && deviceContacts.length > 0 && (
          <div className="relative">
            <Search
              size={15}
              className="text-muted pointer-events-none absolute top-1/2 left-3.5 -translate-y-1/2"
              aria-hidden="true"
            />
            <input
              type="search"
              value={filterText}
              onChange={(e) => setFilterText(e.target.value)}
              placeholder="Filter phone contacts…"
              className="input pr-3 pl-9 text-sm"
              aria-label="Filter phone contacts"
            />
          </div>
        )}

        {!loading && filteredMatches.length > 0 && (
          <div className="space-y-2">
            <p className="section-title flex items-center gap-1.5">
              <Sparkles size={12} className="text-accent-label" aria-hidden="true" />
              Already on Fall Split ({filteredMatches.length})
            </p>
            <div className="card divide-y divide-[var(--surface-glass-border)] overflow-hidden p-0">
              {filteredMatches.map((m) => {
                const isAlreadyFriend =
                  m.friend_status === 'accepted' || existingFriendIds?.has(m.id);
                const isPending = m.friend_status === 'pending' || sentIds.has(m.id);
                const isBusy = busyKey === m.id;
                return (
                  <div key={m.id} className="flex items-center gap-3 px-3.5 py-2.5">
                    <Avatar src={m.avatar_url} name={m.display_name} size={34} />
                    <div className="min-w-0 flex-1">
                      <p className="text-primary truncate text-sm font-medium">{m.display_name}</p>
                      <p className="text-muted truncate text-xs">@{m.username}</p>
                    </div>
                    {isAlreadyFriend ? (
                      <span className="badge-positive gap-1 text-xs">
                        <Check size={12} /> Connected
                      </span>
                    ) : isPending ? (
                      <span className="badge-neutral gap-1 text-xs">
                        <Clock size={12} /> Pending
                      </span>
                    ) : (
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() => void handleAddMatchedFriend(m)}
                        className="btn-primary min-h-8 rounded-full px-3 py-1 text-xs"
                      >
                        <UserPlus size={13} />
                        {isBusy ? 'Adding…' : 'Add'}
                      </button>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        )}

        {!loading && filteredInvitables.length > 0 && (
          <div className="space-y-2">
            <p className="section-title flex items-center gap-1.5">
              <Users size={12} aria-hidden="true" />
              Split or invite ({filteredInvitables.length})
            </p>
            <div className="card max-h-60 divide-y divide-[var(--surface-glass-border)] overflow-y-auto p-0">
              {filteredInvitables.map((entry) => {
                const alreadyAdded =
                  addedGuestKeys.has(entry.key) ||
                  existingGuestNames?.has(entry.displayName.toLowerCase());
                const busy = busyKey === entry.key || busyKey === `wa-${entry.key}`;
                return (
                  <div key={entry.key} className="flex items-center gap-2.5 px-3.5 py-2.5">
                    <Avatar name={entry.displayName} size={32} />
                    <div className="min-w-0 flex-1">
                      <p className="text-primary truncate text-sm font-medium">
                        {entry.displayName}
                      </p>
                      {entry.contactHint && (
                        <p className="text-muted truncate text-[11px]">{entry.contactHint}</p>
                      )}
                    </div>
                    <div className="flex flex-shrink-0 items-center gap-1.5">
                      {alreadyAdded ? (
                        <span className="badge-positive text-[11px]">Added</span>
                      ) : (
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => void handleAddOffAppFromContact(entry)}
                          className="btn-secondary min-h-8 rounded-full px-2.5 py-1 text-[11px]"
                        >
                          {onGuestCreatedOrSelected ? 'Add & split' : 'Add'}
                        </button>
                      )}
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => void handleInviteOffAppContact(entry)}
                        aria-label={`Invite ${entry.displayName} on WhatsApp`}
                        className="btn-ghost h-8 min-h-8 w-8 min-w-8 rounded-full p-0 text-[rgb(var(--color-positive))]"
                      >
                        <MessageCircle size={15} />
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        )}

        {!loading && (unsupported || deviceContacts.length === 0) && (
          <form
            onSubmit={(e) => void handleManualLookupAndAdd(e)}
            className="space-y-3 rounded-2xl border border-[var(--surface-glass-border)] bg-[rgb(var(--color-bg-tertiary)/0.5)] p-3.5"
          >
            <p className="text-secondary text-xs font-medium">
              {unsupported
                ? 'Quick lookup or add by phone / email:'
                : 'No contacts loaded yet — check a phone number or email directly:'}
            </p>
            <input
              type="text"
              value={manualName}
              onChange={(e) => setManualName(e.target.value)}
              placeholder="Friend's name (optional)"
              className="input text-sm"
              maxLength={60}
            />
            <input
              type="text"
              value={manualContact}
              onChange={(e) => setManualContact(e.target.value)}
              placeholder="Phone or email"
              className="input text-sm"
              maxLength={100}
              required
            />
            {manualMatch && (
              <div className="flex items-center justify-between gap-2 rounded-xl border border-[rgb(var(--color-accent)/0.3)] bg-[rgb(var(--color-accent)/0.08)] px-3 py-2">
                <div className="flex min-w-0 items-center gap-2">
                  <Avatar src={manualMatch.avatar_url} name={manualMatch.display_name} size={30} />
                  <div className="min-w-0">
                    <p className="text-primary truncate text-xs font-semibold">
                      {manualMatch.display_name}
                    </p>
                    <p className="text-muted truncate text-[11px]">@{manualMatch.username}</p>
                  </div>
                </div>
                <button
                  type="button"
                  disabled={busyKey === manualMatch.id}
                  onClick={() => void handleAddMatchedFriend(manualMatch)}
                  className="btn-primary min-h-8 rounded-full px-3 py-1 text-xs"
                >
                  <UserPlus size={12} /> Add
                </button>
              </div>
            )}
            <button
              type="submit"
              disabled={manualChecking}
              className="btn-primary w-full text-xs"
            >
              {manualChecking ? 'Checking…' : 'Check & Add'}
            </button>
          </form>
        )}
      </div>
    </SheetDialog>
  );
}
