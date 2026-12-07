import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useAuth } from '../../context/AuthContext';
import { db } from '../../lib/supabase';
import { invalidateLedgerCaches } from '../../lib/pageCache';
import { PageHeader } from '../../components/layout/PageHeader';
import { GroupBadge } from '../../components/ui/CategoryIcon';
import { ErrorMessage } from '../../components/ui/ErrorMessage';
import { Spinner } from '../../components/ui/Spinner';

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
