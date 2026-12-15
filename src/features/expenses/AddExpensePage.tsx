import { useEffect, useMemo, useState } from 'react';
import { useLocation, useSearchParams } from 'react-router-dom';
import { useAuth } from '../auth/AuthContext';
import { PageHeader } from '../../app/PageHeader';
import { ROUTES } from '../../app/routes';
import { ErrorMessage } from '../../components/ui/ErrorMessage';
import { Spinner } from '../../components/ui/Spinner';
import { getLocalDateKey } from '../../lib/date';
import { CacheKey, STALE_TTL_MS, readCache, writeCache } from '../../lib/pageCache';
import { supabase } from '../../lib/supabase';
import type { CoreSplitMethod, Group, Profile } from '../../types';
import { ExpenseForm, type ExpenseFormInitialValues } from './ExpenseForm';
import type { SplitParticipant } from './splitAllocation';

interface DuplicateFromState {
  title?: string;
  amountStr?: string;
  category?: string;
  notes?: string;
  groupId?: string | null;
  splitMethod?: CoreSplitMethod;
  participantIds?: string[];
}

interface ComposerDirectorySnapshot {
  groups: Group[];
  friends: SplitParticipant[];
  groupMembersMap: Record<string, SplitParticipant[]>;
}

/**
 * Loads active friends & groups (instant local cache first, SWR refresh online), resolves prefill hints, and renders ExpenseForm.
 */
export function AddExpensePage() {
  const { user } = useAuth();
  const [searchParams] = useSearchParams();
  const location = useLocation();
  const duplicateState = (location.state as { duplicateFrom?: DuplicateFromState } | null)
    ?.duplicateFrom;

  const queryGroupId = searchParams.get('groupId') ?? duplicateState?.groupId ?? null;
  const queryFriendId = searchParams.get('friendId');

  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [groups, setGroups] = useState<Group[]>([]);
  const [friends, setFriends] = useState<SplitParticipant[]>([]);
  const [groupMembersMap, setGroupMembersMap] = useState<Record<string, SplitParticipant[]>>({});

  useEffect(() => {
    if (!user) return;
    let active = true;

    const dirKey = CacheKey.composerDirectory ?? 'composer:directory';
    const cached = readCache<ComposerDirectorySnapshot>(user.id, dirKey, STALE_TTL_MS);
    if (cached.data) {
      setGroups(cached.data.groups);
      setFriends(cached.data.friends);
      setGroupMembersMap(cached.data.groupMembersMap);
      setLoading(false);
      if (!cached.isStale || (typeof navigator !== 'undefined' && navigator.onLine === false)) {
        return;
      }
    }

    const loadParticipants = async () => {
      if (!cached.data) setLoading(true);
      setError(null);
      try {
        const [reqRes, groupMembershipsRes] = await Promise.all([
          supabase
            .from('friend_requests')
            .select('sender_id, receiver_id')
            .eq('status', 'accepted')
            .or(`sender_id.eq.${user.id},receiver_id.eq.${user.id}`),
          supabase
            .from('group_members')
            .select('group_id, group:groups(*)')
            .eq('user_id', user.id)
            .is('removed_at', null),
        ]);

        if (reqRes.error || groupMembershipsRes.error) {
          throw reqRes.error ?? groupMembershipsRes.error;
        }

        const friendIds = ((reqRes.data ?? []) as Array<{ sender_id: string; receiver_id: string }>)
          .map((r) => (r.sender_id === user.id ? r.receiver_id : r.sender_id))
          .filter(Boolean);

        const activeGroups: Group[] = [];
        for (const row of (groupMembershipsRes.data ?? []) as Array<{
          group?: Group | Group[] | null;
        }>) {
          const grp = Array.isArray(row.group) ? row.group[0] : row.group;
          if (grp && !grp.archived_at) {
            activeGroups.push(grp);
          }
        }

        const [friendProfilesRes, allGroupMembersRes] = await Promise.all([
          friendIds.length > 0
            ? supabase
                .from('discoverable_profiles')
                .select('id, display_name, avatar_url')
                .in('id', friendIds)
            : Promise.resolve({ data: [], error: null }),
          activeGroups.length > 0
            ? supabase
                .from('group_members')
                .select(
                  'group_id, user_id, profile:profiles!group_members_user_id_fkey(id, display_name, avatar_url)'
                )
                .in(
                  'group_id',
                  activeGroups.map((g) => g.id)
                )
                .is('removed_at', null)
            : Promise.resolve({ data: [], error: null }),
        ]);

        if (!active) return;

        const loadedFriends: SplitParticipant[] = (
          (friendProfilesRes.data ?? []) as unknown as Array<
            Pick<Profile, 'id' | 'display_name' | 'avatar_url'>
          >
        )
          .map((p) => ({
            userId: p.id,
            displayName: p.display_name,
            avatarUrl: p.avatar_url ?? null,
          }))
          .sort((a, b) => a.displayName.localeCompare(b.displayName));

        const nextGroupMembersMap: Record<string, SplitParticipant[]> = {};
        for (const row of (allGroupMembersRes.data ?? []) as unknown as Array<{
          group_id: string;
          user_id: string;
          profile?:
            | Pick<Profile, 'id' | 'display_name' | 'avatar_url'>
            | Array<Pick<Profile, 'id' | 'display_name' | 'avatar_url'>>
            | null;
        }>) {
          const prof = Array.isArray(row.profile) ? row.profile[0] : row.profile;
          if (!prof) continue;
          const bucket = nextGroupMembersMap[row.group_id] ?? [];
          bucket.push({
            userId: row.user_id,
            displayName: row.user_id === user.id ? 'You' : prof.display_name,
            avatarUrl: prof.avatar_url ?? null,
          });
          nextGroupMembersMap[row.group_id] = bucket;
        }

        const sortedGroups = activeGroups.sort((a, b) => a.name.localeCompare(b.name));
        setGroups(sortedGroups);
        setFriends(loadedFriends);
        setGroupMembersMap(nextGroupMembersMap);
        writeCache<ComposerDirectorySnapshot>(user.id, dirKey, {
          groups: sortedGroups,
          friends: loadedFriends,
          groupMembersMap: nextGroupMembersMap,
        });
      } catch {
        if (active && !cached.data)
          setError('Could not load friends and groups. Please try again.');
      } finally {
        if (active) setLoading(false);
      }
    };

    void loadParticipants();
    return () => {
      active = false;
    };
  }, [user]);

  const initialValues = useMemo<ExpenseFormInitialValues | null>(() => {
    if (!user) return null;
    const resolvedGroupId =
      queryGroupId && groups.some((g) => g.id === queryGroupId) ? queryGroupId : null;

    let initialParticipantIds: string[];
    if (duplicateState?.participantIds && duplicateState.participantIds.length > 0) {
      initialParticipantIds = duplicateState.participantIds;
    } else if (resolvedGroupId) {
      initialParticipantIds = Array.from(
        new Set([user.id, ...(groupMembersMap[resolvedGroupId] ?? []).map((m) => m.userId)])
      );
    } else if (queryFriendId && friends.some((f) => f.userId === queryFriendId)) {
      initialParticipantIds = [user.id, queryFriendId];
    } else if (friends.length > 0) {
      initialParticipantIds = [user.id, friends[0]!.userId];
    } else {
      initialParticipantIds = [user.id];
    }

    return {
      title: duplicateState?.title ?? '',
      amountStr: duplicateState?.amountStr ?? '',
      expenseDate: getLocalDateKey(),
      category: duplicateState?.category ?? '',
      notes: duplicateState?.notes ?? '',
      groupId: resolvedGroupId,
      splitState: {
        method: duplicateState?.splitMethod ?? 'equal',
        participantIds: initialParticipantIds,
        multiPayerMode: false,
        singlePayerId: user.id,
        payerAmounts: {},
        unequalAmounts: {},
        percentages: {},
        shareWeights: {},
      },
    };
  }, [duplicateState, friends, groupMembersMap, groups, queryFriendId, queryGroupId, user]);

  if (loading || !initialValues) {
    return (
      <div>
        <PageHeader title="Add Expense" back={ROUTES.home} />
        <div className="flex justify-center py-16">
          <Spinner size={28} />
        </div>
      </div>
    );
  }

  if (error) {
    return (
      <div>
        <PageHeader title="Add Expense" back={ROUTES.home} />
        <div className="page-content pt-4">
          <ErrorMessage message={error} />
        </div>
      </div>
    );
  }

  const backTarget = queryGroupId
    ? ROUTES.groupDetail(queryGroupId)
    : queryFriendId
      ? ROUTES.friendDetail(queryFriendId)
      : ROUTES.home;

  return (
    <ExpenseForm
      mode="create"
      groups={groups}
      groupMembersMap={groupMembersMap}
      friends={friends}
      initialValues={initialValues}
      backTo={backTarget}
    />
  );
}
