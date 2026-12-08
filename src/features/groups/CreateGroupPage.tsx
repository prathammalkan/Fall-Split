import { useEffect, useState, type FormEvent } from 'react';
import { useNavigate } from 'react-router-dom';
import { Check } from 'lucide-react';
import { useAuth } from '../auth/AuthContext';
import { PageHeader } from '../../app/PageHeader';
import { ROUTES } from '../../app/routes';
import { Avatar } from '../../components/ui/Avatar';
import { GroupBadge } from '../../components/ui/CategoryIcon';
import { ErrorMessage } from '../../components/ui/ErrorMessage';
import { Spinner } from '../../components/ui/Spinner';
import { toSafeErrorMessage } from '../../lib/errorMessages';
import { invalidateLedgerCaches } from '../../lib/pageCache';
import { consumeRateLimit, formatRateLimitMessage, RATE_LIMITS } from '../../lib/rateLimiter';
import { db, supabase } from '../../lib/supabase';
import type { Group, Profile } from '../../types';

const GROUP_TYPES: Array<{ value: Group['type']; label: string }> = [
  { value: 'trip', label: 'Trip' },
  { value: 'household', label: 'Home' },
  { value: 'event', label: 'Event' },
  { value: 'custom', label: 'Other' },
];

/**
 * Focused group creation flow with atomic owner membership and optional initial friends.
 */
export function CreateGroupPage() {
  const { user } = useAuth();
  const navigate = useNavigate();

  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [type, setType] = useState<Group['type']>('trip');
  const [friends, setFriends] = useState<Profile[]>([]);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!user) return;
    let active = true;
    const loadFriends = async () => {
      const { data: reqData } = await supabase
        .from('friend_requests')
        .select('sender_id, receiver_id')
        .eq('status', 'accepted')
        .or(`sender_id.eq.${user.id},receiver_id.eq.${user.id}`);

      const friendIds = ((reqData ?? []) as Array<{ sender_id: string; receiver_id: string }>)
        .map((r) => (r.sender_id === user.id ? r.receiver_id : r.sender_id))
        .filter(Boolean);

      if (friendIds.length === 0 || !active) return;

      const { data: profiles } = await supabase
        .from('discoverable_profiles')
        .select('id, username, display_name, avatar_url')
        .in('id', friendIds);

      if (active && profiles) {
        setFriends(
          (profiles as unknown as Profile[]).sort((a, b) =>
            a.display_name.localeCompare(b.display_name)
          )
        );
      }
    };
    void loadFriends();
    return () => {
      active = false;
    };
  }, [user]);

  const toggleFriend = (id: string) => {
    setSelectedIds((prev) =>
      prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id]
    );
  };

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (!user || submitting) return;

    const cleanName = name.trim();
    if (!cleanName) {
      setError('Enter a group name.');
      return;
    }

    const limitResult = consumeRateLimit('groupCreate', RATE_LIMITS.groupCreate, user.id);
    if (!limitResult.allowed) {
      setError(formatRateLimitMessage('group creations', limitResult.retryAfterSeconds));
      return;
    }

    setSubmitting(true);
    setError(null);
    try {
      const { data: groupId, error: rpcErr } = await db.rpc('create_group_with_owner', {
        p_name: cleanName,
        p_description: description.trim() || null,
        p_type: type,
      });

      if (rpcErr || !groupId) {
        setError(toSafeErrorMessage(rpcErr, 'Could not create group. Please try again.'));
        return;
      }

      if (selectedIds.length > 0) {
        await Promise.allSettled(
          selectedIds.map((friendId) =>
            db.rpc('add_friend_to_group', {
              p_group_id: groupId,
              p_friend_id: friendId,
            })
          )
        );
      }

      invalidateLedgerCaches(user.id);
      navigate(ROUTES.groupDetail(groupId), { replace: true });
    } catch (err) {
      setError(toSafeErrorMessage(err, 'Could not create group. Check your connection.'));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div>
      <PageHeader title="New Group" back={ROUTES.groups} />

      <form onSubmit={handleSubmit} className="page-content space-y-5 pt-4 pb-10">
        {error && <ErrorMessage message={error} />}

        <div>
          <span className="field-label">Type</span>
          <div className="grid grid-cols-4 gap-2">
            {GROUP_TYPES.map((item) => {
              const selected = type === item.value;
              return (
                <button
                  key={item.value}
                  type="button"
                  onClick={() => setType(item.value)}
                  className={`flex flex-col items-center gap-1.5 rounded-2xl border p-2.5 text-xs font-medium transition-all ${
                    selected
                      ? 'border-[rgb(var(--color-accent))] bg-[rgb(var(--color-accent)/0.1)] text-[rgb(var(--color-accent))]'
                      : 'text-secondary border-[rgb(var(--color-border))] bg-[rgb(var(--color-bg-secondary))]'
                  }`}
                >
                  <GroupBadge type={item.value} size={32} />
                  <span>{item.label}</span>
                </button>
              );
            })}
          </div>
        </div>

        <div>
          <label htmlFor="group-name-input" className="field-label">
            Group Name
          </label>
          <input
            id="group-name-input"
            type="text"
            value={name}
            onChange={(event) => setName(event.target.value)}
            maxLength={60}
            required
            autoFocus
            placeholder="e.g. Goa Trip, Flat 402"
            className="input"
          />
        </div>

        <div>
          <label htmlFor="group-desc-input" className="field-label">
            Notes <span className="text-muted font-normal">(optional)</span>
          </label>
          <input
            id="group-desc-input"
            type="text"
            value={description}
            onChange={(event) => setDescription(event.target.value)}
            maxLength={200}
            placeholder="Short subtitle or dates"
            className="input"
          />
        </div>

        {friends.length > 0 && (
          <div>
            <span className="field-label">
              Add Friends <span className="text-muted font-normal">(optional)</span>
            </span>
            <div className="flex flex-wrap gap-2">
              {friends.map((friend) => {
                const selected = selectedIds.includes(friend.id);
                return (
                  <button
                    key={friend.id}
                    type="button"
                    onClick={() => toggleFriend(friend.id)}
                    aria-pressed={selected}
                    className={`chip cursor-pointer gap-2 py-1.5 pr-3 pl-1.5 text-xs font-medium ${
                      selected
                        ? 'text-primary border-[rgb(var(--color-accent))] bg-[rgb(var(--color-accent)/0.12)]'
                        : ''
                    }`}
                  >
                    <Avatar src={friend.avatar_url} name={friend.display_name} size={22} />
                    <span>{friend.display_name}</span>
                    {selected && <Check size={12} className="text-[rgb(var(--color-accent))]" />}
                  </button>
                );
              })}
            </div>
          </div>
        )}

        <button type="submit" disabled={submitting} className="btn-primary w-full">
          {submitting ? <Spinner size={18} /> : 'Create group'}
        </button>
      </form>
    </div>
  );
}
