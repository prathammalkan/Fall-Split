import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Check, Plus } from 'lucide-react';
import { useAuth } from '../../context/AuthContext';
import { db } from '../../lib/supabase';
import { CacheKey, invalidateLedgerCaches, readCache } from '../../lib/pageCache';
import { PageHeader } from '../../components/layout/PageHeader';
import { Avatar } from '../../components/ui/Avatar';
import { GroupBadge } from '../../components/ui/CategoryIcon';
import { ErrorMessage } from '../../components/ui/ErrorMessage';
import { Spinner } from '../../components/ui/Spinner';

interface QuickFriendOption {
  id: string;
  username: string;
  display_name: string;
  avatar_url: string | null;
}

interface CachedFriendsPayload {
  friends?: Array<{ profile?: QuickFriendOption }>;
}

const GROUP_TYPES = [
  { value: 'trip', label: 'Trip & travel', subtitle: 'Vacations & getaways' },
  { value: 'household', label: 'Home & flatmates', subtitle: 'Rent, groceries & bills' },
  { value: 'event', label: 'Events & nights out', subtitle: 'Parties, dinners & tickets' },
  { value: 'custom', label: 'Custom group', subtitle: 'Anything shared' },
] as const;

type GroupType = (typeof GROUP_TYPES)[number]['value'];

export function CreateGroupPage() {
  const { user } = useAuth();
  const navigate = useNavigate();
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [groupType, setGroupType] = useState<GroupType>('custom');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [friends, setFriends] = useState<QuickFriendOption[]>([]);
  const [selectedFriendIds, setSelectedFriendIds] = useState<string[]>([]);

  useEffect(() => {
    if (!user?.id) return;
    let cancelled = false;

    const cached = readCache<CachedFriendsPayload>(user.id, CacheKey.friendsList);
    if (cached.data && Array.isArray(cached.data.friends)) {
      const profiles = cached.data.friends
        .map((f) => f.profile)
        .filter((p): p is QuickFriendOption => Boolean(p?.id));
      if (profiles.length > 0) setFriends(profiles);
    }

    if (typeof db?.from !== 'function') return;
    void (async () => {
      try {
        const { data: reqs, error: reqErr } = await db
          .from('friend_requests')
          .select('sender_id, receiver_id')
          .or(`sender_id.eq.${user.id},receiver_id.eq.${user.id}`)
          .eq('status', 'accepted');
        if (cancelled || reqErr || !Array.isArray(reqs)) return;
        const ids = Array.from(
          new Set(
            (reqs as Array<{ sender_id: string; receiver_id: string }>).map((r) =>
              r.sender_id === user.id ? r.receiver_id : r.sender_id
            )
          )
        );
        if (ids.length === 0) return;
        const { data: profilesData, error: profErr } = await db
          .from('discoverable_profiles')
          .select('id, username, display_name, avatar_url')
          .in('id', ids);
        if (!cancelled && !profErr && Array.isArray(profilesData)) {
          setFriends(profilesData as QuickFriendOption[]);
        }
      } catch {
        // Optional quick-pick list best-effort only.
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [user?.id]);

  const toggleFriend = (friendId: string) => {
    setSelectedFriendIds((prev) =>
      prev.includes(friendId) ? prev.filter((id) => id !== friendId) : [...prev, friendId]
    );
  };

  const handleCreate = async () => {
    if (!user) return;
    const trimmedName = name.trim();
    if (!trimmedName) {
      setError('Group name is required.');
      return;
    }
    setSaving(true);
    setError(null);

    try {
      const { data: groupId, error: createError } = await db.rpc('create_group_with_owner', {
        p_name: trimmedName,
        p_description: description.trim() || null,
        p_type: groupType,
      });

      if (createError || typeof groupId !== 'string') {
        setError('Failed to create the group and add you as its admin. Please try again.');
        return;
      }

      if (selectedFriendIds.length > 0 && typeof db?.rpc === 'function') {
        await Promise.allSettled(
          selectedFriendIds.map((friendId) =>
            db.rpc('add_friend_to_group', {
              p_group_id: groupId,
              p_friend_id: friendId,
            })
          )
        );
      }

      invalidateLedgerCaches(user.id);
      navigate(`/groups/${groupId}`, { replace: true });
    } catch {
      setError('Failed to create the group and add you as its admin. Please try again.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div>
      <PageHeader title="New group" back />
      <div className="page-content space-y-5 pt-4">
        {error && <ErrorMessage message={error} />}

        <div className="grid grid-cols-2 gap-2.5">
          {GROUP_TYPES.map((t) => {
            const active = groupType === t.value;
            return (
              <button
                key={t.value}
                type="button"
                aria-pressed={active}
                onClick={() => setGroupType(t.value)}
                className={`flex flex-col items-start gap-2 rounded-2xl border p-3.5 text-left transition-all active:scale-97 ${
                  active
                    ? 'border-[rgb(var(--color-accent))] bg-[rgb(var(--color-accent)/0.1)] ring-1 ring-[rgb(var(--color-accent)/0.4)]'
                    : 'border-[var(--surface-glass-border)] bg-[rgb(var(--color-bg-secondary))] hover:border-[rgb(var(--color-accent)/0.3)]'
                }`}
              >
                <GroupBadge type={t.value} size={34} />
                <div>
                  <p className="text-primary text-xs font-semibold">{t.label}</p>
                  <p className="text-muted text-[11px]">{t.subtitle}</p>
                </div>
              </button>
            );
          })}
        </div>

        <div className="card space-y-4">
          <div>
            <label htmlFor="group-name-input" className="section-title mb-1.5 block">
              Group name *
            </label>
            <input
              id="group-name-input"
              type="text"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="e.g. Goa Trip 2025"
              className="input"
              maxLength={80}
              autoFocus
            />
          </div>

          <div>
            <label htmlFor="group-desc-input" className="section-title mb-1.5 block">
              Description (optional)
            </label>
            <textarea
              id="group-desc-input"
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="What is this group for?"
              className="input"
              rows={2}
              maxLength={200}
            />
          </div>

          <div className="flex items-center justify-between border-t border-[var(--surface-glass-border)] pt-3 text-xs">
            <span className="text-muted">Currency</span>
            <span className="text-primary font-semibold">₹ INR</span>
          </div>
        </div>

        {friends.length > 0 && (
          <div className="card space-y-2.5">
            <div className="flex items-center justify-between">
              <p className="text-primary text-sm font-medium">Add friends now</p>
              <span className="text-muted text-[11px]">
                {selectedFriendIds.length > 0
                  ? `${selectedFriendIds.length} selected`
                  : 'Optional'}
              </span>
            </div>
            <div className="flex flex-wrap gap-2">
              {friends.map((friend) => {
                const selected = selectedFriendIds.includes(friend.id);
                return (
                  <button
                    key={friend.id}
                    type="button"
                    onClick={() => toggleFriend(friend.id)}
                    aria-pressed={selected}
                    className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-medium transition ${
                      selected
                        ? 'border-[rgb(var(--color-accent))] bg-[rgb(var(--color-accent)/0.14)] text-[rgb(var(--color-accent-text))]'
                        : 'border-[var(--surface-glass-border)] bg-[rgb(var(--color-bg-secondary))] text-secondary'
                    }`}
                  >
                    <Avatar src={friend.avatar_url} name={friend.display_name} size={18} />
                    <span className="max-w-[120px] truncate">{friend.display_name}</span>
                    {selected ? (
                      <Check size={12} aria-hidden="true" />
                    ) : (
                      <Plus size={12} className="text-muted" aria-hidden="true" />
                    )}
                  </button>
                );
              })}
            </div>
          </div>
        )}

        <button
          onClick={() => void handleCreate()}
          disabled={saving || !name.trim()}
          className="btn-primary w-full rounded-2xl"
        >
          {saving ? <Spinner size={18} /> : null}
          Create group
        </button>
      </div>
    </div>
  );
}
