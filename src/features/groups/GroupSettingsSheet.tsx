import { useEffect, useState, type FormEvent } from 'react';
import { Archive, LogOut, Trash2 } from 'lucide-react';
import { ErrorMessage } from '../../components/ui/ErrorMessage';
import { SheetDialog } from '../../components/ui/SheetDialog';
import { Spinner } from '../../components/ui/Spinner';
import type { Group } from '../../types';

const GROUP_TYPES: Array<{ value: Group['type']; label: string }> = [
  { value: 'trip', label: 'Trip' },
  { value: 'household', label: 'Home' },
  { value: 'event', label: 'Event' },
  { value: 'custom', label: 'Other' },
];

interface GroupSettingsSheetProps {
  open: boolean;
  onClose: () => void;
  group: Group;
  isAdmin: boolean;
  actionError: string | null;
  savingEdit: boolean;
  archiving: boolean;
  leaving: boolean;
  deleting: boolean;
  onSaveDetails: (details: {
    name: string;
    description: string | null;
    type: Group['type'];
  }) => void;
  onToggleArchive: () => void;
  onLeaveGroup: () => void;
  onDeleteGroup: () => void;
}

/**
 * Unified group settings sheet for editing metadata, archiving, leaving, or deleting.
 */
export function GroupSettingsSheet({
  open,
  onClose,
  group,
  isAdmin,
  actionError,
  savingEdit,
  archiving,
  leaving,
  deleting,
  onSaveDetails,
  onToggleArchive,
  onLeaveGroup,
  onDeleteGroup,
}: GroupSettingsSheetProps) {
  const [name, setName] = useState(group.name);
  const [description, setDescription] = useState(group.description ?? '');
  const [type, setType] = useState<Group['type']>(group.type);
  const [confirmMode, setConfirmMode] = useState<'none' | 'leave' | 'delete'>('none');

  useEffect(() => {
    if (open) {
      setName(group.name);
      setDescription(group.description ?? '');
      setType(group.type);
      setConfirmMode('none');
    }
  }, [group.description, group.name, group.type, open]);

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault();
    const trimmed = name.trim();
    if (!trimmed) return;
    onSaveDetails({
      name: trimmed,
      description: description.trim() || null,
      type,
    });
  };

  if (!open) return null;

  return (
    <SheetDialog onClose={onClose} title="Group settings">
      <div className="space-y-5">
        {actionError && <ErrorMessage message={actionError} />}

        {isAdmin && confirmMode === 'none' && (
          <form onSubmit={handleSubmit} className="space-y-3.5">
            <div>
              <label htmlFor="edit-group-name" className="field-label">
                Name
              </label>
              <input
                id="edit-group-name"
                type="text"
                value={name}
                onChange={(event) => setName(event.target.value)}
                maxLength={60}
                required
                className="input"
              />
            </div>

            <div>
              <label htmlFor="edit-group-desc" className="field-label">
                Notes
              </label>
              <input
                id="edit-group-desc"
                type="text"
                value={description}
                onChange={(event) => setDescription(event.target.value)}
                maxLength={200}
                placeholder="Optional notes"
                className="input"
              />
            </div>

            <div>
              <span className="field-label">Type</span>
              <div className="grid grid-cols-4 gap-1.5">
                {GROUP_TYPES.map((item) => (
                  <button
                    key={item.value}
                    type="button"
                    onClick={() => setType(item.value)}
                    className={`rounded-xl border px-2 py-2 text-xs font-medium transition-colors ${
                      type === item.value
                        ? 'border-[rgb(var(--color-accent))] bg-[rgb(var(--color-accent)/0.12)] text-[rgb(var(--color-accent))]'
                        : 'text-secondary border-[rgb(var(--color-border))]'
                    }`}
                  >
                    {item.label}
                  </button>
                ))}
              </div>
            </div>

            <button
              type="submit"
              disabled={savingEdit || !name.trim()}
              className="btn-primary w-full"
            >
              {savingEdit ? <Spinner size={16} /> : 'Save changes'}
            </button>
          </form>
        )}

        {confirmMode === 'leave' ? (
          <div className="space-y-3 rounded-2xl border border-[rgb(var(--color-negative)/0.3)] bg-[rgb(var(--color-negative)/0.06)] p-4">
            <p className="text-primary text-sm font-semibold">Leave {group.name}?</p>
            <p className="text-secondary text-xs">
              You can only leave after your balances in this group are settled.
            </p>
            <div className="flex gap-2">
              <button
                type="button"
                onClick={() => setConfirmMode('none')}
                className="btn-secondary flex-1 text-xs"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={onLeaveGroup}
                disabled={leaving}
                className="btn-destructive flex-1 text-xs"
              >
                {leaving ? <Spinner size={14} /> : 'Confirm leave'}
              </button>
            </div>
          </div>
        ) : confirmMode === 'delete' ? (
          <div className="space-y-3 rounded-2xl border border-[rgb(var(--color-negative)/0.35)] bg-[rgb(var(--color-negative)/0.08)] p-4">
            <p className="text-primary text-sm font-semibold">Delete {group.name}?</p>
            <p className="text-secondary text-xs">
              This removes the group for everyone once all balances are settled.
            </p>
            <div className="flex gap-2">
              <button
                type="button"
                onClick={() => setConfirmMode('none')}
                className="btn-secondary flex-1 text-xs"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={onDeleteGroup}
                disabled={deleting}
                className="btn-destructive flex-1 text-xs"
              >
                {deleting ? <Spinner size={14} /> : 'Delete group'}
              </button>
            </div>
          </div>
        ) : (
          <div className="space-y-2 border-t border-[rgb(var(--color-border))] pt-4">
            {isAdmin && (
              <button
                type="button"
                onClick={onToggleArchive}
                disabled={archiving}
                className="btn-secondary w-full"
              >
                <Archive size={15} aria-hidden="true" />
                {group.archived_at ? 'Unarchive group' : 'Archive group'}
              </button>
            )}
            <button
              type="button"
              onClick={() => setConfirmMode('leave')}
              className="btn-secondary w-full text-[rgb(var(--color-negative))]"
            >
              <LogOut size={15} aria-hidden="true" />
              Leave group
            </button>
            {isAdmin && (
              <button
                type="button"
                onClick={() => setConfirmMode('delete')}
                className="btn-destructive w-full"
              >
                <Trash2 size={15} aria-hidden="true" />
                Delete group
              </button>
            )}
          </div>
        )}
      </div>
    </SheetDialog>
  );
}
