import { Link } from 'react-router-dom';
import { QrCode, Shield, ShieldOff, UserMinus, UserPlus } from 'lucide-react';
import { ROUTES } from '../../app/routes';
import { Avatar } from '../../components/ui/Avatar';
import { ErrorMessage } from '../../components/ui/ErrorMessage';
import { SheetDialog } from '../../components/ui/SheetDialog';
import { Spinner } from '../../components/ui/Spinner';
import type { GroupMember, Profile } from '../../types';

export interface GroupMemberWithProfile extends GroupMember {
  profile: Profile;
}

interface AddFriendToGroupSheetProps {
  open: boolean;
  onClose: () => void;
  loading: boolean;
  availableFriends: Profile[];
  addingFriendId: string | null;
  error: string | null;
  onAddFriend: (friendId: string) => void;
  onOpenInvite: () => void;
}

/**
 * Sheet for adding connected friends to the group or opening the group invite QR code.
 */
export function AddFriendToGroupSheet({
  open,
  onClose,
  loading,
  availableFriends,
  addingFriendId,
  error,
  onAddFriend,
  onOpenInvite,
}: AddFriendToGroupSheetProps) {
  if (!open) return null;

  return (
    <SheetDialog onClose={onClose} title="Add to group">
      <div className="space-y-4">
        {error && <ErrorMessage message={error} />}

        {loading ? (
          <div className="flex justify-center py-8">
            <Spinner size={24} />
          </div>
        ) : availableFriends.length === 0 ? (
          <div className="rounded-2xl border border-[rgb(var(--color-border))] bg-[rgb(var(--color-bg-tertiary)/0.4)] p-4 text-center">
            <p className="text-secondary text-sm">
              All of your connected friends are already in this group.
            </p>
            <Link
              to={ROUTES.friends}
              onClick={onClose}
              className="btn-ghost mt-2 inline-flex text-xs font-medium text-[rgb(var(--color-accent))]"
            >
              Find or add more friends
            </Link>
          </div>
        ) : (
          <div className="card-grouped divide-y divide-[rgb(var(--color-border)/0.7)]">
            {availableFriends.map((friend) => (
              <div
                key={friend.id}
                className="flex items-center justify-between gap-3 px-3.5 py-2.5"
              >
                <div className="flex min-w-0 items-center gap-2.5">
                  <Avatar src={friend.avatar_url} name={friend.display_name} size={34} />
                  <div className="min-w-0">
                    <p className="text-primary truncate text-sm font-medium">
                      {friend.display_name}
                    </p>
                    <p className="text-muted truncate text-xs">@{friend.username}</p>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => onAddFriend(friend.id)}
                  disabled={addingFriendId === friend.id}
                  className="btn-primary min-h-8 rounded-full px-3 text-xs"
                >
                  {addingFriendId === friend.id ? (
                    <Spinner size={14} />
                  ) : (
                    <>
                      <UserPlus size={13} aria-hidden="true" />
                      Add
                    </>
                  )}
                </button>
              </div>
            ))}
          </div>
        )}

        <button
          type="button"
          onClick={() => {
            onClose();
            onOpenInvite();
          }}
          className="btn-secondary w-full text-xs"
        >
          <QrCode size={15} aria-hidden="true" />
          Share group invite QR link
        </button>
      </div>
    </SheetDialog>
  );
}

interface ManageMemberSheetProps {
  member: GroupMemberWithProfile | null;
  onClose: () => void;
  hasUnsettledBalance: boolean;
  actionLoading: boolean;
  error: string | null;
  onSetRole: (role: 'admin' | 'member') => void;
  onRemove: () => void;
}

/**
 * Admin sheet to promote/demote a group member or remove them when settled.
 */
export function ManageMemberSheet({
  member,
  onClose,
  hasUnsettledBalance,
  actionLoading,
  error,
  onSetRole,
  onRemove,
}: ManageMemberSheetProps) {
  if (!member) return null;

  const isMemberAdmin = member.role === 'admin';

  return (
    <SheetDialog onClose={onClose} title={member.profile.display_name}>
      <div className="space-y-4">
        <div className="flex items-center gap-3">
          <Avatar src={member.profile.avatar_url} name={member.profile.display_name} size={44} />
          <div>
            <p className="text-primary text-sm font-semibold">{member.profile.display_name}</p>
            <p className="text-muted text-xs">
              @{member.profile.username} · {isMemberAdmin ? 'Admin' : 'Member'}
            </p>
          </div>
        </div>

        {error && <ErrorMessage message={error} />}

        <div className="space-y-2.5">
          <button
            type="button"
            onClick={() => onSetRole(isMemberAdmin ? 'member' : 'admin')}
            disabled={actionLoading}
            className="btn-secondary w-full"
          >
            {actionLoading ? (
              <Spinner size={16} />
            ) : isMemberAdmin ? (
              <>
                <ShieldOff size={15} aria-hidden="true" /> Demote to member
              </>
            ) : (
              <>
                <Shield size={15} aria-hidden="true" /> Make admin
              </>
            )}
          </button>

          <button
            type="button"
            onClick={onRemove}
            disabled={actionLoading || hasUnsettledBalance}
            className="btn-destructive w-full disabled:opacity-50"
          >
            <UserMinus size={15} aria-hidden="true" />
            {hasUnsettledBalance ? 'Settle balance before removing' : 'Remove from group'}
          </button>
        </div>
      </div>
    </SheetDialog>
  );
}
