import { useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { ArrowRight, Check, Layers, Plus, Sparkles, Users, X } from 'lucide-react';
import { format } from 'date-fns';
import { useAuth } from '../../context/AuthContext';
import { db, supabase } from '../../lib/supabase';
import { equalSplit } from '../../lib/splits';
import { evaluateAmountExpression } from '../../lib/money';
import { formatINR } from '../../lib/formatINR';
import { CATEGORIES } from '../../lib/categories';
import { toSafeErrorMessage } from '../../lib/errorMessages';
import { queueOfflineOperation } from '../../lib/offlineQueue';
import { invalidateLedgerCaches } from '../../lib/pageCache';
import { SheetDialog } from './SheetDialog';
import { Avatar } from './Avatar';
import { Spinner } from './Spinner';
import { ErrorMessage } from './ErrorMessage';
import type { Group, Profile } from '../../types';

export interface QuickSplitModalProps {
  onClose: () => void;
  initialFriendId?: string;
  initialGroupId?: string;
  onCreated?: () => void;
}

const AMOUNT_PRESETS = [100, 200, 500, 1000] as const;

const QUICK_TITLES: { label: string; category: (typeof CATEGORIES)[number]; emoji: string }[] = [
  { label: 'Dinner', category: 'Food & Drink', emoji: '🍽️' },
  { label: 'Chai & Snacks', category: 'Food & Drink', emoji: '☕' },
  { label: 'Cab', category: 'Transport', emoji: '🚕' },
  { label: 'Groceries', category: 'Shopping', emoji: '🛒' },
  { label: 'Movie', category: 'Entertainment', emoji: '🎬' },
];

export function QuickSplitModal({
  onClose,
  initialFriendId,
  initialGroupId,
  onCreated,
}: QuickSplitModalProps) {
  const { user, profile, emailVerified } = useAuth();
  const navigate = useNavigate();

  const [friends, setFriends] = useState<Profile[]>([]);
  const [groups, setGroups] = useState<Group[]>([]);
  const [contactsLoading, setContactsLoading] = useState(true);
  const [contactsError, setContactsError] = useState<string | null>(null);

  const [amountStr, setAmountStr] = useState('');
  const [title, setTitle] = useState('');
  const [category, setCategory] = useState('');
  const [selectedGroupId, setSelectedGroupId] = useState<string | null>(initialGroupId ?? null);
  const [selectedFriendIds, setSelectedFriendIds] = useState<string[]>(() =>
    initialFriendId && !initialGroupId ? [initialFriendId] : []
  );
  const [groupMemberProfiles, setGroupMemberProfiles] = useState<Profile[]>([]);
  const [payerUserId, setPayerUserId] = useState<string>(() => user?.id ?? '');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!user?.id) return;
    let cancelled = false;
    setContactsLoading(true);
    setContactsError(null);

    void (async () => {
      try {
        const [reqRes, grpRes] = await Promise.all([
          supabase
            .from('friend_requests')
            .select('sender_id, receiver_id')
            .eq('status', 'accepted')
            .or(`sender_id.eq.${user.id},receiver_id.eq.${user.id}`),
          supabase
            .from('group_members')
            .select('group_id, groups (*)')
            .eq('user_id', user.id)
            .is('removed_at', null),
        ]);

        if (reqRes.error) throw reqRes.error;
        if (grpRes.error) throw grpRes.error;

        const reqRows = (reqRes.data ?? []) as unknown as {
          sender_id: string;
          receiver_id: string;
        }[];
        const friendIds = Array.from(
          new Set(
            reqRows
              .map((r) => (r.sender_id === user.id ? r.receiver_id : r.sender_id))
              .filter((id): id is string => Boolean(id && id !== user.id))
          )
        );

        let friendProfiles: Profile[] = [];
        if (friendIds.length > 0) {
          const profRes = await supabase
            .from('discoverable_profiles')
            .select('id, username, display_name, avatar_url')
            .in('id', friendIds);
          if (profRes.error) throw profRes.error;
          friendProfiles = (profRes.data ?? []) as unknown as Profile[];
        }

        const activeGroups = ((grpRes.data ?? []) as unknown as { groups: Group | null }[])
          .map((row) => row.groups)
          .filter((g): g is Group => Boolean(g && !g.archived_at));

        if (!cancelled) {
          setFriends(friendProfiles);
          setGroups(activeGroups);
          if (
            initialFriendId &&
            !initialGroupId &&
            friendProfiles.some((f) => f.id === initialFriendId)
          ) {
            setSelectedFriendIds([initialFriendId]);
          }
          if (!payerUserId) {
            setPayerUserId(user.id);
          }
        }
      } catch {
        if (!cancelled) {
          setContactsError('Could not load friends or groups.');
        }
      } finally {
        if (!cancelled) {
          setContactsLoading(false);
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [user?.id, initialFriendId, initialGroupId, payerUserId]);

  useEffect(() => {
    if (!user?.id || !selectedGroupId) {
      setGroupMemberProfiles([]);
      return;
    }
    let cancelled = false;
    void (async () => {
      const { data: gmRows, error: gmErr } = await supabase
        .from('group_members')
        .select('user_id')
        .eq('group_id', selectedGroupId)
        .is('removed_at', null);
      if (gmErr || !gmRows || cancelled) return;
      const typedGmRows = gmRows as unknown as { user_id: string }[];
      const memberIds = Array.from(
        new Set(
          typedGmRows
            .map((r) => r.user_id)
            .filter((id): id is string => Boolean(id && id !== user.id))
        )
      );
      if (memberIds.length === 0) {
        if (!cancelled) setGroupMemberProfiles([]);
        return;
      }
      const { data: profRows } = await supabase
        .from('discoverable_profiles')
        .select('id, username, display_name, avatar_url')
        .in('id', memberIds);
      if (!cancelled) {
        setGroupMemberProfiles((profRows ?? []) as unknown as Profile[]);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [selectedGroupId, user?.id]);

  const parsedAmount = useMemo(() => evaluateAmountExpression(amountStr), [amountStr]);
  const amountPaise = parsedAmount.paise ?? 0;

  const currentUserId = user?.id ?? '';
  const participantProfiles = useMemo(() => {
    if (!currentUserId) return [];
    const selfProfile: Profile = {
      id: currentUserId,
      username: profile?.username ?? 'you',
      display_name: profile?.display_name ?? 'You',
      avatar_url: profile?.avatar_url ?? null,
    } as Profile;

    const others = selectedGroupId
      ? groupMemberProfiles
      : friends.filter((f) => selectedFriendIds.includes(f.id));
    return [selfProfile, ...others.filter((p) => p.id !== currentUserId)];
  }, [currentUserId, profile, selectedGroupId, groupMemberProfiles, friends, selectedFriendIds]);

  const sharePreviewPaise = useMemo(() => {
    if (amountPaise <= 0 || participantProfiles.length < 2) return 0;
    return Math.round(amountPaise / participantProfiles.length);
  }, [amountPaise, participantProfiles.length]);

  const toggleFriend = (id: string) => {
    setSelectedGroupId(null);
    setSelectedFriendIds((prev) =>
      prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id]
    );
    if (payerUserId !== user?.id && payerUserId !== id) {
      setPayerUserId(user?.id ?? '');
    }
  };

  const selectGroup = (groupId: string) => {
    setSelectedFriendIds([]);
    setSelectedGroupId((prev) => (prev === groupId ? null : groupId));
    setPayerUserId(user?.id ?? '');
  };

  const handleOpenFullEditor = () => {
    onClose();
    const params = new URLSearchParams();
    if (selectedGroupId) params.set('groupId', selectedGroupId);
    else if (selectedFriendIds.length === 1) params.set('friendId', selectedFriendIds[0]!);
    const qs = params.toString();
    navigate(`/expenses/new${qs ? `?${qs}` : ''}`, {
      state: {
        duplicateFrom: {
          title: title.trim(),
          amountPaise: amountPaise > 0 ? amountPaise : 0,
          groupId: selectedGroupId,
          splitMethod: 'equal',
          category: category || null,
          notes: null,
        },
      },
    });
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!user?.id || saving) return;
    setError(null);

    if (!emailVerified) {
      setError('Verify your email to create expenses.');
      return;
    }

    const trimmedTitle = title.trim();
    if (!trimmedTitle) {
      setError('Enter a short title (e.g. Dinner or Cab).');
      return;
    }

    if (!amountPaise || amountPaise <= 0) {
      setError(parsedAmount.error ?? 'Enter a valid amount greater than zero.');
      return;
    }

    if (amountPaise > 100_000_000_000) {
      setError('Amount exceeds the maximum allowed limit.');
      return;
    }

    if (participantProfiles.length < 2) {
      setError('Select at least one friend or a group to split with.');
      return;
    }

    const validPayerId = participantProfiles.some((p) => p.id === payerUserId)
      ? payerUserId
      : user.id;

    const shareIds = participantProfiles.map((p) => p.id);
    const { allocations } = equalSplit(amountPaise, shareIds);
    const expenseShares = allocations.map((a) => ({
      userId: a.userId,
      amountPaise: a.amountPaise,
      percentage: null,
      shareWeight: null,
    }));
    const payerAmounts = [{ userId: validPayerId, amountPaise }];
    const idempotencyKey = `qexp-${user.id}-${Date.now()}-${crypto.randomUUID()}`;
    const todayIso = format(new Date(), 'yyyy-MM-dd');

    const expenseInput = {
      title: trimmedTitle,
      amount_paise: amountPaise,
      currency: 'INR',
      split_method: 'equal',
      group_id: selectedGroupId,
      creator_id: user.id,
      expense_date: todayIso,
      category: category || null,
      notes: null,
    };

    setSaving(true);
    try {
      if (typeof navigator !== 'undefined' && !navigator.onLine) {
        await queueOfflineOperation({
          type: 'create_expense',
          payload: {
            ...expenseInput,
            idempotency_key: idempotencyKey,
            payers: payerAmounts,
            shares: expenseShares,
            items: [],
          },
          idempotencyKey,
        });
        invalidateLedgerCaches(user.id);
        window.dispatchEvent(new CustomEvent('fs:ledger-updated'));
        onCreated?.();
        onClose();
        return;
      }

      const { data: createdId, error: rpcErr } = await db.rpc('create_expense_with_records', {
        p_expense: { ...expenseInput, idempotency_key: idempotencyKey },
        p_payers: payerAmounts,
        p_shares: expenseShares,
      });

      if (rpcErr || !createdId) {
        setError(toSafeErrorMessage(rpcErr, 'Could not save expense. Please try again.'));
        return;
      }

      invalidateLedgerCaches(user.id);
      window.dispatchEvent(new CustomEvent('fs:ledger-updated'));
      onCreated?.();
      onClose();
    } catch (err) {
      setError(toSafeErrorMessage(err, 'Could not save expense. Please try again.'));
    } finally {
      setSaving(false);
    }
  };

  const singleFriend =
    !selectedGroupId && selectedFriendIds.length === 1
      ? friends.find((f) => f.id === selectedFriendIds[0])
      : null;

  return (
    <SheetDialog title="Quick split expense" onClose={() => !saving && onClose()}>
      <form onSubmit={(e) => void handleSubmit(e)} className="space-y-4 p-5">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <span className="flex h-8 w-8 items-center justify-center rounded-xl bg-[rgb(var(--color-accent-bright)/0.16)] text-[rgb(var(--color-accent-text))]">
              <Sparkles size={16} aria-hidden="true" />
            </span>
            <div>
              <h2 className="text-primary text-base font-bold">Quick Split</h2>
              <p className="text-muted text-[11px]">Fast equal split in 3 taps</p>
            </div>
          </div>

          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={handleOpenFullEditor}
              className="chip cursor-pointer text-[11px] font-semibold text-[rgb(var(--color-accent-text))]"
            >
              <span>Full editor</span>
              <ArrowRight size={12} aria-hidden="true" />
            </button>
            <button
              type="button"
              onClick={onClose}
              disabled={saving}
              className="btn-ghost min-h-9 rounded-full p-1.5"
              aria-label="Close quick split"
            >
              <X size={18} aria-hidden="true" />
            </button>
          </div>
        </div>

        {/* Amount Hero Field */}
        <div className="rounded-2xl border border-[var(--surface-glass-border)] bg-[var(--surface-control)] p-3.5">
          <label
            htmlFor="quick-split-amount"
            className="text-muted mb-1 block text-[11px] font-semibold tracking-wider uppercase"
          >
            Amount (INR)
          </label>
          <div className="flex items-baseline gap-1.5">
            <span className="text-muted text-2xl font-bold">₹</span>
            <input
              id="quick-split-amount"
              type="text"
              inputMode="decimal"
              autoFocus
              value={amountStr}
              onChange={(e) => setAmountStr(e.target.value)}
              placeholder="0"
              className="text-primary w-full bg-transparent text-3xl font-extrabold tracking-tight tabular-nums outline-none placeholder:text-[rgb(var(--color-text-muted)/0.45)]"
              aria-label="Expense amount in rupees"
            />
          </div>
          {parsedAmount.isExpression && parsedAmount.paise !== null && (
            <p className="text-muted mt-1 text-xs tabular-nums">
              = {formatINR(parsedAmount.paise)}
            </p>
          )}
          <div className="mt-2.5 flex flex-wrap gap-1.5">
            {AMOUNT_PRESETS.map((preset) => (
              <button
                key={preset}
                type="button"
                onClick={() => setAmountStr(String(preset))}
                className="chip cursor-pointer py-1 text-[11px] tabular-nums"
              >
                ₹{preset}
              </button>
            ))}
          </div>
        </div>

        {/* Description + Instant Label Chips */}
        <div className="space-y-2">
          <input
            type="text"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            placeholder="What was it for? (e.g. Dinner, Cab, Chai)"
            maxLength={120}
            className="input"
            aria-label="Expense description"
          />
          <div className="no-scrollbar flex gap-1.5 overflow-x-auto pb-0.5">
            {QUICK_TITLES.map((item) => {
              const isSelected = title.trim().toLowerCase() === item.label.toLowerCase();
              return (
                <button
                  key={item.label}
                  type="button"
                  onClick={() => {
                    setTitle(item.label);
                    setCategory(item.category);
                  }}
                  className={`chip flex-shrink-0 cursor-pointer text-[11px] ${
                    isSelected
                      ? 'border-[rgb(var(--color-accent-bright))] bg-[rgb(var(--color-accent-bright)/0.2)] text-[rgb(var(--color-accent-text))]'
                      : ''
                  }`}
                >
                  <span aria-hidden="true">{item.emoji}</span>
                  <span>{item.label}</span>
                </button>
              );
            })}
          </div>
        </div>

        {/* Friends & Groups Quick Selector */}
        <div className="space-y-2">
          <div className="flex items-center justify-between">
            <p className="section-title">Split with</p>
            {participantProfiles.length >= 2 && sharePreviewPaise > 0 && (
              <span className="text-xs font-semibold text-[rgb(var(--color-positive))] tabular-nums">
                {formatINR(sharePreviewPaise)} / person ({participantProfiles.length})
              </span>
            )}
          </div>

          {contactsLoading ? (
            <div className="flex items-center gap-2 py-2">
              <Spinner size={16} />
              <span className="text-muted text-xs">Loading people &amp; groups…</span>
            </div>
          ) : contactsError ? (
            <ErrorMessage message={contactsError} />
          ) : friends.length === 0 && groups.length === 0 ? (
            <div className="rounded-xl border border-[var(--surface-glass-border)] bg-[var(--surface-control)] p-3 text-center">
              <p className="text-secondary text-xs">
                Add a friend or create a group first to split.
              </p>
              <button
                type="button"
                onClick={() => {
                  onClose();
                  navigate('/people');
                }}
                className="btn-secondary mt-2 min-h-9 px-3 py-1.5 text-xs"
              >
                <Plus size={14} /> Go to People
              </button>
            </div>
          ) : (
            <div className="no-scrollbar flex gap-2 overflow-x-auto pb-1">
              {groups.map((g) => {
                const active = selectedGroupId === g.id;
                return (
                  <button
                    key={g.id}
                    type="button"
                    onClick={() => selectGroup(g.id)}
                    className={`flex flex-shrink-0 items-center gap-2 rounded-2xl border px-3 py-2 text-xs font-semibold transition-all ${
                      active
                        ? 'border-[rgb(var(--color-accent-bright))] bg-[rgb(var(--color-accent-bright)/0.2)] text-[rgb(var(--color-accent-text))]'
                        : 'text-secondary border-[var(--surface-glass-border)] bg-[var(--surface-control)]'
                    }`}
                  >
                    <Layers size={14} aria-hidden="true" />
                    <span className="max-w-[110px] truncate">{g.name}</span>
                    {active && <Check size={13} aria-hidden="true" />}
                  </button>
                );
              })}

              {friends.map((f) => {
                const active = !selectedGroupId && selectedFriendIds.includes(f.id);
                return (
                  <button
                    key={f.id}
                    type="button"
                    onClick={() => toggleFriend(f.id)}
                    className={`flex flex-shrink-0 items-center gap-2 rounded-2xl border px-2.5 py-1.5 text-xs font-medium transition-all ${
                      active
                        ? 'border-[rgb(var(--color-accent-bright))] bg-[rgb(var(--color-accent-bright)/0.2)] text-[rgb(var(--color-accent-text))]'
                        : 'text-secondary border-[var(--surface-glass-border)] bg-[var(--surface-control)]'
                    }`}
                  >
                    <Avatar src={f.avatar_url} name={f.display_name} size={24} />
                    <span className="max-w-[96px] truncate">{f.display_name.split(' ')[0]}</span>
                    {active && <Check size={13} aria-hidden="true" />}
                  </button>
                );
              })}
            </div>
          )}
        </div>

        {/* Paid by toggle for crisp 2-party direction */}
        {singleFriend && (
          <div className="segmented grid-cols-2" role="group" aria-label="Paid by selector">
            <button
              type="button"
              onClick={() => setPayerUserId(user?.id ?? '')}
              className={`segmented-item ${
                payerUserId === user?.id ? 'segmented-item-active' : 'text-secondary'
              }`}
            >
              You paid
            </button>
            <button
              type="button"
              onClick={() => setPayerUserId(singleFriend.id)}
              className={`segmented-item ${
                payerUserId === singleFriend.id ? 'segmented-item-active' : 'text-secondary'
              }`}
            >
              {singleFriend.display_name.split(' ')[0]} paid
            </button>
          </div>
        )}

        {error && <ErrorMessage message={error} />}

        <div className="flex gap-2 pt-1">
          <button
            type="button"
            onClick={onClose}
            disabled={saving}
            className="btn-secondary flex-1"
          >
            Cancel
          </button>
          <button
            type="submit"
            disabled={saving || amountPaise <= 0 || participantProfiles.length < 2}
            className="btn-primary flex-[1.6]"
          >
            {saving ? (
              <>
                <Spinner size={16} /> Saving…
              </>
            ) : (
              <>
                <Users size={15} aria-hidden="true" />
                {amountPaise > 0 ? `Split ${formatINR(amountPaise)}` : 'Split expense'}
              </>
            )}
          </button>
        </div>
      </form>
    </SheetDialog>
  );
}
