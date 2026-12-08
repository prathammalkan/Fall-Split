import type { Tables } from './database.types';

export type Profile = Tables<'profiles'>;
export type FriendRequest = Tables<'friend_requests'>;
export type InvitationToken = Tables<'invitation_tokens'>;
export type Group = Tables<'groups'>;
export type GroupMember = Tables<'group_members'>;
export type Expense = Tables<'expenses'>;
export type ExpensePayer = Tables<'expense_payers'>;
export type ExpenseShare = Tables<'expense_shares'>;
export type Settlement = Tables<'settlements'>;
export type Notification = Tables<'notifications'>;
export type NotificationPreference = Tables<'notification_preferences'>;
export type PushSubscription = Tables<'push_subscriptions'>;

export interface PairBalance {
  userId: string;
  otherUserId: string;
  netPaise: number;
  groupId?: string | null;
}

export interface FriendBalanceItem {
  profile: Profile;
  friendRequestId: string;
  netPaise: number;
}

export interface SuggestedFriendProfile {
  id: string;
  username: string;
  display_name: string;
  avatar_url: string | null;
  shared_groups_count: number;
  pending_direction: string | null;
}

export interface GroupBalanceItem {
  other_user_id: string;
  net_paise: number;
}

export interface GroupWithBalance extends Group {
  memberCount: number;
  netPaise: number;
}

export interface SimplifiedDebt {
  fromUserId: string;
  toUserId: string;
  amountPaise: number;
  fromProfile?: Profile;
  toProfile?: Profile;
}

export interface SplitResult {
  allocations: { userId: string; amountPaise: number }[];
  reconciled: boolean;
}

export type CoreSplitMethod = 'equal' | 'unequal' | 'percentage' | 'shares';
