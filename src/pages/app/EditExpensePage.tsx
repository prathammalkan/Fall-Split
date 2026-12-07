import { useEffect, useState, useCallback, useMemo, useRef } from 'react';
import {
  isNativePlatform,
  openNativeAppSettings,
  pickNativeReceiptImage,
} from '../../lib/platform';
import { useParams, useNavigate } from 'react-router-dom';
import Decimal from 'decimal.js';
import { ChevronDown, Plus, Minus, Camera } from 'lucide-react';
import { useAuth } from '../../context/AuthContext';
import { supabase, db } from '../../lib/supabase';
import { invalidateLedgerCaches } from '../../lib/pageCache';
import { evaluateAmountExpression } from '../../lib/money';
import { formatINR } from '../../lib/formatINR';
import { CATEGORIES } from '../../lib/categories';
import {
  equalSplit,
  unequalSplit,
  percentageSplit,
  sharesSplit,
  validateMultiplePayers,
  sumPercentagesDecimal,
} from '../../lib/splits';
import { validateReceiptFile } from '../../lib/receiptImage';
import { PageHeader } from '../../components/layout/PageHeader';
import { Avatar } from '../../components/ui/Avatar';
import { Spinner } from '../../components/ui/Spinner';
import { ErrorMessage } from '../../components/ui/ErrorMessage';
import { AmountExpressionInput } from '../../components/ui/AmountExpressionInput';

const EditPctDecimal = Decimal.clone({ precision: 30, rounding: Decimal.ROUND_HALF_UP });
const MAX_EXPENSE_PAISE = 100_000_000_000;

type EditableSplitMethod = 'equal' | 'unequal' | 'percentage' | 'shares' | 'manual';

const EDIT_SPLIT_METHODS: { value: EditableSplitMethod; label: string }[] = [
  { value: 'equal', label: 'Equal' },
  { value: 'unequal', label: 'Custom' },
  { value: 'percentage', label: 'Percentages' },
  { value: 'shares', label: 'Shares' },
  { value: 'manual', label: 'Manual' },
];

interface ParticipantProfileSummary {
  id?: string;
  display_name: string;
  avatar_url: string | null;
}

interface ExistingExpense {
  id: string;
  title: string;
  amount_paise: number;
  expense_date: string;
  notes: string | null;
  category: string | null;
  split_method: string;
  creator_id: string;
  group_id?: string | null;
  receipt_url?: string | null;
  status: string;
  updated_at: string;
  expense_payers: {
    user_id: string;
    amount_paise: number;
    profile?: ParticipantProfileSummary | null;
  }[];
  expense_shares: {
    user_id: string;
    amount_paise: number;
    percentage: number | null;
    share_weight: number | null;
    profile?: ParticipantProfileSummary | null;
  }[];
}

interface EditablePayer {
  userId: string;
  displayName: string;
  avatarUrl: string | null;
  amountStr: string;
  amountPaise: number;
}

interface EditableShare {
  userId: string;
  displayName: string;
  avatarUrl: string | null;
  selected: boolean;
  amountStr: string;
  amountPaise: number;
  percentage?: number;
  shareWeight?: number;
}

function toEditableSplitMethod(method: string): EditableSplitMethod {
  if (
    method === 'equal' ||
    method === 'unequal' ||
    method === 'percentage' ||
    method === 'shares' ||
    method === 'manual'
  ) {
    return method;
  }
  return 'equal';
}

function formatPaiseFixed(paise: number): string {
  return (paise / 100).toFixed(2);
}

export function EditExpensePage() {
  const { expenseId } = useParams<{ expenseId: string }>();
  const { user } = useAuth();
  const navigate = useNavigate();
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [original, setOriginal] = useState<ExistingExpense | null>(null);
  const [title, setTitle] = useState('');
  const [amountStr, setAmountStr] = useState('');
  const [expenseDate, setExpenseDate] = useState('');
  const [notes, setNotes] = useState('');
  const [category, setCategory] = useState('');
  const [showSplitEditor, setShowSplitEditor] = useState(false);
  const [splitEdited, setSplitEdited] = useState(false);
  const [editSplitMethod, setEditSplitMethod] = useState<EditableSplitMethod>('equal');
  const [editPayers, setEditPayers] = useState<EditablePayer[]>([]);
  const [editShares, setEditShares] = useState<EditableShare[]>([]);
  const [extraProfilesLoaded, setExtraProfilesLoaded] = useState(false);
  const receiptInputRef = useRef<HTMLInputElement | null>(null);
  const [receiptFile, setReceiptFile] = useState<File | null>(null);
  const [existingReceiptSignedUrl, setExistingReceiptSignedUrl] = useState<string | null>(null);
  const [receiptError, setReceiptError] = useState<string | null>(null);
  const [photosPermissionBlocked, setPhotosPermissionBlocked] = useState(false);
  const [removeReceiptRequested, setRemoveReceiptRequested] = useState(false);

  const receiptPreviewUrl = useMemo(() => {
    if (!receiptFile || typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') {
      return null;
    }
    return URL.createObjectURL(receiptFile);
  }, [receiptFile]);

  const initializeSplitEditorFromExpense = useCallback(
    (data: ExistingExpense, currentUserId: string) => {
      const profileMap = new Map<string, { displayName: string; avatarUrl: string | null }>();
      for (const payer of data.expense_payers) {
        if (payer.profile?.display_name) {
          profileMap.set(payer.user_id, {
            displayName: payer.profile.display_name,
            avatarUrl: payer.profile.avatar_url ?? null,
          });
        }
      }
      for (const share of data.expense_shares) {
        if (share.profile?.display_name) {
          profileMap.set(share.user_id, {
            displayName: share.profile.display_name,
            avatarUrl: share.profile.avatar_url ?? null,
          });
        }
      }

      const resolveLabel = (uid: string) =>
        profileMap.get(uid)?.displayName ?? (uid === currentUserId ? 'You' : uid);
      const resolveAvatar = (uid: string) => profileMap.get(uid)?.avatarUrl ?? null;

      setEditSplitMethod(toEditableSplitMethod(data.split_method));
      setEditPayers(
        data.expense_payers.map((p) => ({
          userId: p.user_id,
          displayName: resolveLabel(p.user_id),
          avatarUrl: resolveAvatar(p.user_id),
          amountStr: formatPaiseFixed(p.amount_paise),
          amountPaise: p.amount_paise,
        }))
      );

      const shareIds = new Set(data.expense_shares.map((s) => s.user_id));
      const initialShares: EditableShare[] = data.expense_shares.map((s) => ({
        userId: s.user_id,
        displayName: resolveLabel(s.user_id),
        avatarUrl: resolveAvatar(s.user_id),
        selected: true,
        amountStr: formatPaiseFixed(s.amount_paise),
        amountPaise: s.amount_paise,
        percentage: s.percentage ?? undefined,
        shareWeight: s.share_weight ?? 1,
      }));
      for (const p of data.expense_payers) {
        if (!shareIds.has(p.user_id)) {
          initialShares.push({
            userId: p.user_id,
            displayName: resolveLabel(p.user_id),
            avatarUrl: resolveAvatar(p.user_id),
            selected: false,
            amountStr: '0.00',
            amountPaise: 0,
            percentage: undefined,
            shareWeight: 1,
          });
        }
      }
      setEditShares(initialShares);
      setSplitEdited(false);
    },
    []
  );

  const fetchExpenseData = useCallback(async () => {
    if (!expenseId || !user) return;
    try {
      const { data: rawData, error: loadErr } = await supabase
        .from('expenses')
        .select(
          '*, expense_payers (user_id, amount_paise, profile:user_id (id, display_name, avatar_url)), expense_shares (user_id, amount_paise, percentage, share_weight, profile:user_id (id, display_name, avatar_url))'
        )
        .eq('id', expenseId)
        .eq('creator_id', user.id)
        .in('status', ['active', 'confirmed', 'pending_approval', 'disputed'])
        .single();
      if (loadErr) {
        setLoadError(
          loadErr.code === 'PGRST116'
            ? 'Expense not found or you cannot edit it.'
            : 'Expense could not be loaded. Please try again.'
        );
        return;
      }
      const data = rawData as unknown as ExistingExpense | null;
      if (!data) {
        setLoadError('Expense not found or you cannot edit it.');
        return;
      }
      setOriginal(data);
      setTitle(data.title);
      setAmountStr((data.amount_paise / 100).toFixed(2));
      setExpenseDate(data.expense_date);
      setNotes(data.notes ?? '');
      setCategory(data.category ?? '');
      setRemoveReceiptRequested(false);
      setReceiptFile(null);
      setReceiptError(null);
      setExistingReceiptSignedUrl(null);
      if (data.receipt_url) {
        try {
          const storageClient = (
            supabase as unknown as {
              storage?: {
                from: (bucket: string) => {
                  createSignedUrl?: (
                    path: string,
                    expiresIn: number
                  ) => Promise<{ data?: { signedUrl?: string } | null; error?: unknown }>;
                };
              };
            }
          ).storage;
          const bucket = storageClient?.from('receipts');
          if (bucket && typeof bucket.createSignedUrl === 'function') {
            const { data: signedData } = await bucket.createSignedUrl(data.receipt_url, 300);
            if (signedData?.signedUrl) {
              setExistingReceiptSignedUrl(signedData.signedUrl);
            }
          }
        } catch {
          // Non-fatal: receipt preview simply omitted.
        }
      }
      initializeSplitEditorFromExpense(data, user.id);
    } catch {
      setLoadError('Expense could not be loaded. Please try again.');
    } finally {
      setLoading(false);
    }
  }, [expenseId, user, initializeSplitEditorFromExpense]);

  const load = useCallback(async () => {
    if (!expenseId || !user) return;
    setLoading(true);
    setLoadError(null);
    await fetchExpenseData();
  }, [expenseId, user, fetchExpenseData]);

  useEffect(() => {
    let active = true;
    const timer = setTimeout(() => {
      if (active) {
        void fetchExpenseData();
      }
    }, 0);
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [fetchExpenseData]);

  useEffect(() => {
    if (
      !receiptPreviewUrl ||
      typeof URL === 'undefined' ||
      typeof URL.revokeObjectURL !== 'function'
    ) {
      return;
    }
    return () => {
      URL.revokeObjectURL(receiptPreviewUrl);
    };
  }, [receiptPreviewUrl]);

  const applyPickedReceiptFile = (file: File | null) => {
    setReceiptError(null);
    if (!file) {
      setReceiptFile(null);
      return;
    }
    const validation = validateReceiptFile(file);
    if (!validation.valid) {
      setReceiptFile(null);
      setReceiptError(validation.error ?? 'Invalid receipt image.');
      return;
    }
    setRemoveReceiptRequested(false);
    setReceiptFile(file);
  };

  const handlePickReceipt = async () => {
    setReceiptError(null);
    setPhotosPermissionBlocked(false);
    if (isNativePlatform()) {
      const picked = await pickNativeReceiptImage();
      if (picked.cancelled) {
        if (picked.denied) {
          setPhotosPermissionBlocked(Boolean(picked.permanentlyDenied));
        }
        if (picked.error) {
          setReceiptError(picked.error);
        }
        return;
      }
      applyPickedReceiptFile(picked.file);
      return;
    }
    receiptInputRef.current?.click();
  };

  const handleReceiptFileChange = (event: React.ChangeEvent<HTMLInputElement>) => {
    applyPickedReceiptFile(event.target.files?.[0] ?? null);
  };

  const handleAutoFillEditedPercentage = () => {
    const active = editShares.filter((s) => s.selected);
    if (active.length === 0) return;
    const currentSum = sumPercentagesDecimal(active.map((s) => s.percentage ?? 0));
    const remainingDec = new EditPctDecimal(100)
      .minus(currentSum.toString())
      .toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
    if (remainingDec.lte(0)) return;
    const targetUserId =
      active.find((s) => s.percentage === undefined || s.percentage === 0)?.userId ??
      active[active.length - 1]!.userId;
    setEditShares((prev) =>
      prev.map((s) => {
        if (s.userId !== targetUserId) return s;
        const nextPct = new EditPctDecimal((s.percentage ?? 0).toString())
          .plus(remainingDec)
          .toDecimalPlaces(2, Decimal.ROUND_HALF_UP)
          .toNumber();
        return { ...s, percentage: nextPct };
      })
    );
    setSplitEdited(true);
  };

  const evaluatedAmount = useMemo(() => evaluateAmountExpression(amountStr), [amountStr]);

  const loadExtraParticipants = useCallback(async () => {
    if (!original || !user || extraProfilesLoaded || original.split_method === 'itemized') return;
    setExtraProfilesLoaded(true);
    try {
      let candidates: ParticipantProfileSummary[] = [];
      if (original.group_id) {
        const { data, error: gmErr } = await supabase
          .from('group_members')
          .select('profiles!group_members_user_id_fkey (id, display_name, avatar_url)')
          .eq('group_id', original.group_id)
          .is('removed_at', null);
        if (!gmErr && Array.isArray(data)) {
          candidates = (data as unknown as Array<{ profiles: ParticipantProfileSummary | null }>)
            .map((r) => r.profiles)
            .filter((p): p is ParticipantProfileSummary => Boolean(p?.id));
        }
      } else {
        const { data: requests, error: frErr } = await supabase
          .from('friend_requests')
          .select('sender_id, receiver_id')
          .or(`sender_id.eq.${user.id},receiver_id.eq.${user.id}`)
          .eq('status', 'accepted');
        if (!frErr && Array.isArray(requests) && requests.length > 0) {
          const friendIds = (
            requests as unknown as Array<{ sender_id: string; receiver_id: string }>
          ).map((r) => (r.sender_id === user.id ? r.receiver_id : r.sender_id));
          if (friendIds.length > 0) {
            const { data: profs, error: profErr } = await supabase
              .from('discoverable_profiles')
              .select('id, display_name, avatar_url')
              .in('id', friendIds);
            if (!profErr && Array.isArray(profs)) {
              candidates = profs as unknown as ParticipantProfileSummary[];
            }
          }
        }
      }

      if (candidates.length > 0) {
        setEditShares((prev) => {
          const existingIds = new Set(prev.map((s) => s.userId));
          const additions: EditableShare[] = [];
          for (const prof of candidates) {
            if (!prof.id || existingIds.has(prof.id)) continue;
            existingIds.add(prof.id);
            additions.push({
              userId: prof.id,
              displayName: prof.display_name,
              avatarUrl: prof.avatar_url ?? null,
              selected: false,
              amountStr: '0.00',
              amountPaise: 0,
              percentage: undefined,
              shareWeight: 1,
            });
          }
          return additions.length > 0 ? [...prev, ...additions] : prev;
        });
      }
    } catch {
      // Optional contact expansion failed; keep existing participants
    }
  }, [original, user, extraProfilesLoaded]);

  const computeEditedPayers = useCallback(
    (targetAmountPaise: number): { userId: string; amountPaise: number }[] | null => {
      if (targetAmountPaise <= 0 || editPayers.length === 0) return null;
      const payloads =
        editPayers.length === 1
          ? [{ userId: editPayers[0]!.userId, amountPaise: targetAmountPaise }]
          : editPayers.map((p) => ({
              userId: p.userId,
              amountPaise: evaluateAmountExpression(p.amountStr).paise ?? 0,
            }));
      try {
        validateMultiplePayers(targetAmountPaise, payloads);
        return payloads;
      } catch {
        return null;
      }
    },
    [editPayers]
  );

  const computeEditedShares = useCallback(
    (
      targetAmountPaise: number
    ):
      | {
          userId: string;
          amountPaise: number;
          percentage: number | null;
          shareWeight: number | null;
        }[]
      | null => {
      const active = editShares.filter((s) => s.selected);
      if (targetAmountPaise <= 0 || active.length === 0) return null;
      try {
        switch (editSplitMethod) {
          case 'equal':
            return equalSplit(
              targetAmountPaise,
              active.map((s) => s.userId)
            ).allocations.map((a) => ({
              ...a,
              percentage: null,
              shareWeight: null,
            }));
          case 'unequal':
          case 'manual': {
            const allocations = unequalSplit(
              targetAmountPaise,
              active.map((s) => ({
                userId: s.userId,
                amountPaise: evaluateAmountExpression(s.amountStr).paise ?? 0,
              }))
            ).allocations;
            return allocations.map((a) => ({
              ...a,
              percentage: null,
              shareWeight: null,
            }));
          }
          case 'percentage': {
            const pctMap = new Map(active.map((s) => [s.userId, s.percentage ?? 0]));
            const allocations = percentageSplit(
              targetAmountPaise,
              active.map((s) => ({ userId: s.userId, percentage: s.percentage ?? 0 }))
            ).allocations;
            return allocations.map((a) => ({
              ...a,
              percentage: pctMap.get(a.userId) ?? 0,
              shareWeight: null,
            }));
          }
          case 'shares': {
            const weightMap = new Map(active.map((s) => [s.userId, s.shareWeight ?? 1]));
            const allocations = sharesSplit(
              targetAmountPaise,
              active.map((s) => ({ userId: s.userId, shares: s.shareWeight ?? 1 }))
            ).allocations;
            return allocations.map((a) => ({
              ...a,
              percentage: null,
              shareWeight: weightMap.get(a.userId) ?? 1,
            }));
          }
        }
      } catch {
        return null;
      }
    },
    [editShares, editSplitMethod]
  );

  const handleSave = async () => {
    if (!expenseId || !user || !original) return;
    setError(null);

    const newAmount = evaluatedAmount.paise;
    if (newAmount === null || newAmount <= 0 || newAmount > MAX_EXPENSE_PAISE) {
      setError(
        evaluatedAmount.error ??
          (newAmount !== null && newAmount > MAX_EXPENSE_PAISE
            ? 'Amount exceeds maximum allowed limit.'
            : 'Enter a valid amount.')
      );
      return;
    }
    if (!title.trim()) {
      setError('Enter a title.');
      return;
    }

    const amountChanged = newAmount !== original.amount_paise;
    const sharesExist = original.expense_shares.length > 0;

    if (!splitEdited) {
      // If amount changed and this is an equal split, recalculate shares automatically.
      // For other split methods, we cannot safely recalculate without participant input,
      // so we block the save and explain to the user.
      if (amountChanged && sharesExist && original.split_method !== 'equal') {
        setError(
          `The amount has changed but this expense uses a "${original.split_method}" split. ` +
            `Open "Edit payers & split" below to update participant shares for the new amount.`
        );
        return;
      }

      if (amountChanged && newAmount < original.expense_payers.length) {
        setError('Updated total is too small to retain every payer.');
        return;
      }
    }

    let payerPayloads: { userId: string; amountPaise: number }[] | null = null;
    let sharePayloads:
      | {
          userId: string;
          amountPaise: number;
          percentage: number | null;
          shareWeight: number | null;
        }[]
      | null = null;

    if (splitEdited) {
      payerPayloads = computeEditedPayers(newAmount);
      if (!payerPayloads) {
        setError('Payer contributions must be positive and add up to the expense total.');
        return;
      }
      sharePayloads = computeEditedShares(newAmount);
      if (!sharePayloads) {
        setError('Participant shares must add up to the expense total.');
        return;
      }
    }

    if (!navigator.onLine) {
      setError('Editing an existing expense requires an internet connection.');
      return;
    }

    setSaving(true);
    try {
      const rpcPayload = splitEdited
        ? {
            p_expense_id: expenseId,
            p_expected_updated_at: original.updated_at,
            p_title: title.trim(),
            p_amount_paise: newAmount,
            p_expense_date: expenseDate,
            p_notes: notes || null,
            p_category: category || null,
            p_split_method: editSplitMethod,
            p_payers: payerPayloads,
            p_shares: sharePayloads,
          }
        : {
            p_expense_id: expenseId,
            p_expected_updated_at: original.updated_at,
            p_title: title.trim(),
            p_amount_paise: newAmount,
            p_expense_date: expenseDate,
            p_notes: notes || null,
            p_category: category || null,
          };

      const { data: updatedExpenseId, error: updateError } = await db.rpc(
        'update_expense_with_records',
        rpcPayload
      );

      if (updateError || updatedExpenseId !== expenseId) {
        setError(
          updateError?.code === '40001'
            ? 'This expense changed while you were editing it. Reload it and try again.'
            : 'Failed to save changes. The expense was not updated. Please try again.'
        );
        return;
      }

      const storageClient = (
        supabase as unknown as {
          storage?: {
            from: (bucket: string) => {
              upload?: (
                path: string,
                blob: Blob,
                options: { contentType: string; upsert?: boolean }
              ) => Promise<{ error: unknown }>;
              remove?: (paths: string[]) => Promise<{ error: unknown }>;
            };
          };
        }
      ).storage;

      if (receiptFile) {
        const { compressReceiptImage } = await import('../../lib/receiptImage');
        const compressed = await compressReceiptImage(receiptFile);
        const receiptPath = `${user.id}/${expenseId}.${compressed.extension}`;
        const bucket = storageClient?.from('receipts');
        if (!bucket || typeof bucket.upload !== 'function') {
          invalidateLedgerCaches(user.id);
          setError('Changes saved, but receipt storage is unavailable.');
          return;
        }
        const { error: uploadError } = await bucket.upload(receiptPath, compressed.blob, {
          contentType: compressed.contentType,
          upsert: true,
        });
        if (uploadError) {
          invalidateLedgerCaches(user.id);
          setError('Changes saved, but receipt photo upload failed.');
          return;
        }
        const { error: attachErr } = await db.rpc('attach_expense_receipt', {
          p_expense_id: expenseId,
          p_receipt_path: receiptPath,
        });
        if (attachErr) {
          invalidateLedgerCaches(user.id);
          setError('Changes saved, but receipt photo could not be linked.');
          return;
        }
      } else if (removeReceiptRequested && original.receipt_url) {
        const { error: detachErr } = await db.rpc('detach_expense_receipt', {
          p_expense_id: expenseId,
        });
        if (detachErr) {
          invalidateLedgerCaches(user.id);
          setError('Changes saved, but receipt photo could not be removed.');
          return;
        }
        const bucket = storageClient?.from('receipts');
        if (bucket && typeof bucket.remove === 'function') {
          await bucket.remove([original.receipt_url]).catch(() => undefined);
        }
      }

      invalidateLedgerCaches(user.id);
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('fs:ledger-updated'));
      }
      navigate(`/expenses/${expenseId}`, { replace: true });
    } catch {
      setError('Failed to save changes. The expense was not updated. Please try again.');
    } finally {
      setSaving(false);
    }
  };

  if (loading)
    return (
      <div className="flex justify-center py-16">
        <Spinner size={32} />
      </div>
    );
  if (loadError)
    return (
      <div className="p-4">
        <ErrorMessage message={loadError} retry={() => void load()} />
      </div>
    );
  if (!original) return null;

  const newAmount = evaluatedAmount.paise ?? 0;
  const amountValid =
    evaluatedAmount.paise !== null && newAmount > 0 && newAmount <= MAX_EXPENSE_PAISE;
  const amountChanged = amountValid && newAmount !== original.amount_paise;
  const isNonEqualSplit = original.split_method !== 'equal' && original.expense_shares.length > 0;
  const isMultiPayer = original.expense_payers.length > 1;
  const activeShareParticipants = editShares.filter((s) => s.selected);
  const editedPayersValid = !splitEdited || Boolean(computeEditedPayers(newAmount));
  const editedSharesValid = !splitEdited || Boolean(computeEditedShares(newAmount));
  const canSave = splitEdited
    ? amountValid && editedPayersValid && editedSharesValid
    : !isNonEqualSplit || !amountChanged;

  const participantCount = original.expense_shares.length;
  const equalBasePaise = participantCount > 0 ? Math.floor(newAmount / participantCount) : 0;
  const equalRemainder = participantCount > 0 ? newAmount % participantCount : 0;

  const editPayersAllocatedPaise =
    editPayers.length === 1
      ? newAmount
      : editPayers.reduce((sum, p) => sum + (evaluateAmountExpression(p.amountStr).paise ?? 0), 0);
  const editCustomShareSumPaise = activeShareParticipants.reduce(
    (sum, s) => sum + (evaluateAmountExpression(s.amountStr).paise ?? 0),
    0
  );
  const editPctSum = sumPercentagesDecimal(activeShareParticipants.map((s) => s.percentage ?? 0));
  const editPctMatches100 = new EditPctDecimal(editPctSum).minus(100).abs().lte('0.0001');
  const editPctRemaining = new EditPctDecimal(100).minus(editPctSum.toString()).toNumber();
  const computedSharePreview = splitEdited ? computeEditedShares(newAmount) : null;

  return (
    <div className="bg-app min-h-[100dvh]">
      <PageHeader title="Edit expense" back />
      <div className="page-content space-y-4 pt-4">
        {error && <ErrorMessage message={error} />}

        <div>
          <label htmlFor="edit-expense-amount" className="text-muted mb-1 block text-xs">
            Amount (₹)
          </label>
          <AmountExpressionInput
            id="edit-expense-amount"
            value={amountStr}
            onChange={setAmountStr}
            className="h-12 text-xl font-bold"
            placeholder="0.00"
          />
        </div>

        <div>
          <label htmlFor="edit-expense-title" className="text-muted mb-1 block text-xs">
            Title
          </label>
          <input
            id="edit-expense-title"
            type="text"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            className="input"
            maxLength={120}
          />
        </div>

        <div>
          <label htmlFor="edit-expense-date" className="text-muted mb-1 block text-xs">
            Date
          </label>
          <input
            id="edit-expense-date"
            type="date"
            value={expenseDate}
            onChange={(e) => setExpenseDate(e.target.value)}
            className="input"
          />
        </div>

        <div>
          <label htmlFor="edit-expense-category" className="text-muted mb-1 block text-xs">
            Category
          </label>
          <select
            id="edit-expense-category"
            value={category}
            onChange={(e) => setCategory(e.target.value)}
            className="input"
          >
            <option value="">No category</option>
            {CATEGORIES.map((c) => (
              <option key={c} value={c}>
                {c}
              </option>
            ))}
          </select>
        </div>

        <div>
          <label htmlFor="edit-expense-notes" className="text-muted mb-1 block text-xs">
            Notes
          </label>
          <textarea
            id="edit-expense-notes"
            value={notes}
            onChange={(e) => setNotes(e.target.value)}
            className="input"
            rows={2}
            maxLength={500}
          />
        </div>

        {/* Receipt Photo Attachment */}
        <div className="rounded-xl border border-[rgb(var(--color-border))] bg-[rgb(var(--color-bg-secondary))] p-3">
          <div className="flex items-center justify-between gap-2">
            <label
              htmlFor="edit-expense-receipt-input"
              onClick={(event) => {
                if (isNativePlatform()) {
                  event.preventDefault();
                  void handlePickReceipt();
                }
              }}
              className="text-primary flex cursor-pointer items-center gap-2 text-sm font-medium"
            >
              <Camera size={16} className="text-[rgb(var(--color-accent))]" />
              <span>Receipt photo</span>
            </label>
            <input
              ref={receiptInputRef}
              id="edit-expense-receipt-input"
              type="file"
              accept="image/jpeg,image/png,image/webp"
              onChange={handleReceiptFileChange}
              className="sr-only"
            />
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => void handlePickReceipt()}
                className="chip cursor-pointer text-xs font-medium"
              >
                {receiptFile || (original.receipt_url && !removeReceiptRequested)
                  ? 'Replace'
                  : 'Choose image'}
              </button>
              {(receiptFile || (original.receipt_url && !removeReceiptRequested)) && (
                <button
                  type="button"
                  onClick={() => {
                    setReceiptFile(null);
                    setReceiptError(null);
                    if (original.receipt_url) {
                      setRemoveReceiptRequested(true);
                      setExistingReceiptSignedUrl(null);
                    }
                  }}
                  className="text-xs text-[rgb(var(--color-negative))] hover:underline"
                >
                  Remove receipt
                </button>
              )}
            </div>
          </div>
          {receiptFile && (
            <div className="mt-2 flex items-center gap-2.5">
              {receiptPreviewUrl && (
                <img
                  src={receiptPreviewUrl}
                  alt="New receipt preview"
                  className="h-10 w-10 rounded-lg border border-[rgb(var(--color-border))] object-cover"
                />
              )}
              <div className="min-w-0 flex-1">
                <p className="text-primary truncate text-xs font-medium">{receiptFile.name}</p>
                <p className="text-muted text-[11px]">
                  {Math.max(1, Math.round(receiptFile.size / 1024))} KB · Uploads on save
                </p>
              </div>
            </div>
          )}
          {!receiptFile && original.receipt_url && !removeReceiptRequested && (
            <div className="mt-2 flex items-center gap-2.5">
              {existingReceiptSignedUrl && (
                <img
                  src={existingReceiptSignedUrl}
                  alt="Current receipt"
                  className="h-10 w-10 rounded-lg border border-[rgb(var(--color-border))] object-cover"
                />
              )}
              <p className="text-muted text-xs">Receipt photo attached</p>
            </div>
          )}
          {removeReceiptRequested && !receiptFile && (
            <p className="mt-2 text-xs text-[rgb(var(--color-pending))]">
              Receipt photo will be removed when you save.
            </p>
          )}
          {receiptError && (
            <div className="mt-2 space-y-1.5">
              <p className="text-xs text-[rgb(var(--color-negative))]">{receiptError}</p>
              {isNativePlatform() && photosPermissionBlocked && (
                <button
                  type="button"
                  onClick={() => void openNativeAppSettings()}
                  className="btn-secondary min-h-8 px-3 py-1 text-xs"
                >
                  Open App Settings
                </button>
              )}
            </div>
          )}
        </div>

        {/* Collapsible Payers & Split Editor */}
        {original.split_method !== 'itemized' ? (
          <div className="rounded-xl border border-[rgb(var(--color-border))] bg-[rgb(var(--color-bg-secondary))] p-3">
            <button
              type="button"
              aria-expanded={showSplitEditor}
              onClick={() => {
                const next = !showSplitEditor;
                setShowSplitEditor(next);
                if (next) void loadExtraParticipants();
              }}
              className="text-primary flex w-full items-center justify-between text-sm font-medium"
            >
              <span>Edit payers & split</span>
              <ChevronDown
                size={16}
                className={`transition-transform ${showSplitEditor ? 'rotate-180' : ''}`}
              />
            </button>

            {showSplitEditor && (
              <div className="mt-4 space-y-4">
                {splitEdited && (
                  <div className="flex items-center justify-between rounded-lg bg-[rgb(var(--color-accent)/0.08)] px-3 py-1.5 text-xs">
                    <span className="font-medium text-[rgb(var(--color-accent))]">
                      Customizing payers & split
                    </span>
                    <button
                      type="button"
                      onClick={() => initializeSplitEditorFromExpense(original, user?.id ?? '')}
                      className="font-semibold text-[rgb(var(--color-accent))] hover:underline"
                    >
                      Reset split edits
                    </button>
                  </div>
                )}

                {/* Payers Section */}
                <div className="space-y-2">
                  <div className="flex items-center justify-between">
                    <p className="text-muted text-xs font-medium">Paid by</p>
                    {editPayers.length > 1 && newAmount > 0 && (
                      <button
                        type="button"
                        onClick={() => {
                          const even = equalSplit(
                            newAmount,
                            editPayers.map((p) => p.userId)
                          ).allocations;
                          const byId = new Map(even.map((a) => [a.userId, a.amountPaise]));
                          setEditPayers((prev) =>
                            prev.map((p) => {
                              const paise = byId.get(p.userId) ?? 0;
                              return {
                                ...p,
                                amountPaise: paise,
                                amountStr: formatPaiseFixed(paise),
                              };
                            })
                          );
                          setSplitEdited(true);
                        }}
                        className="chip text-xs font-semibold text-[rgb(var(--color-accent))]"
                      >
                        Split payers evenly
                      </button>
                    )}
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    {editShares.map((participant) => {
                      const isPayer = editPayers.some((p) => p.userId === participant.userId);
                      return (
                        <button
                          key={participant.userId}
                          type="button"
                          aria-label={`Toggle payer ${participant.displayName}`}
                          aria-pressed={isPayer}
                          onClick={() => {
                            setEditPayers((prev) => {
                              if (isPayer) {
                                if (prev.length <= 1) return prev;
                                return prev.filter((p) => p.userId !== participant.userId);
                              }
                              return [
                                ...prev,
                                {
                                  userId: participant.userId,
                                  displayName: participant.displayName,
                                  avatarUrl: participant.avatarUrl,
                                  amountStr: '0.00',
                                  amountPaise: 0,
                                },
                              ];
                            });
                            setSplitEdited(true);
                          }}
                          className={`flex items-center gap-1.5 rounded-full px-3 py-1.5 text-xs font-medium transition-all active:scale-96 ${
                            isPayer
                              ? 'bg-[rgb(var(--color-positive)/0.16)] text-[rgb(var(--color-positive))] ring-1 ring-[rgb(var(--color-positive)/0.45)]'
                              : 'bg-tertiary text-secondary hover:text-primary'
                          }`}
                        >
                          <Avatar
                            src={participant.avatarUrl}
                            name={participant.displayName}
                            size={18}
                          />
                          {participant.displayName}
                        </button>
                      );
                    })}
                  </div>

                  {editPayers.length === 1 ? (
                    <p className="text-muted text-xs tabular-nums">
                      {editPayers[0]!.displayName} pays {formatINR(newAmount)}
                    </p>
                  ) : (
                    <div className="space-y-2 pt-1">
                      {editPayers.map((payer) => (
                        <div key={payer.userId} className="flex items-center gap-2">
                          <span className="text-primary min-w-0 flex-1 truncate text-sm">
                            {payer.displayName}
                          </span>
                          <AmountExpressionInput
                            compact
                            wrapperClassName="w-32"
                            className="text-sm"
                            value={payer.amountStr}
                            onChange={(val) => {
                              const paise = evaluateAmountExpression(val).paise ?? 0;
                              setEditPayers((prev) =>
                                prev.map((p) =>
                                  p.userId === payer.userId
                                    ? { ...p, amountStr: val, amountPaise: paise }
                                    : p
                                )
                              );
                              setSplitEdited(true);
                            }}
                            aria-label={`Payer amount for ${payer.displayName}`}
                            placeholder="0.00"
                          />
                        </div>
                      ))}
                      <p
                        className={`text-right text-xs tabular-nums ${
                          editPayersAllocatedPaise === newAmount && newAmount > 0
                            ? 'text-[rgb(var(--color-positive))]'
                            : 'text-[rgb(var(--color-negative))]'
                        }`}
                      >
                        Payers: {formatINR(editPayersAllocatedPaise)} of {formatINR(newAmount)}
                      </p>
                    </div>
                  )}
                </div>

                {/* Split Method Selector */}
                <div className="border-app space-y-2 border-t pt-3">
                  <p className="text-muted text-xs font-medium">Split method</p>
                  <div className="segmented grid-cols-3 gap-1 sm:grid-cols-5">
                    {EDIT_SPLIT_METHODS.map((m) => (
                      <button
                        key={m.value}
                        type="button"
                        aria-pressed={editSplitMethod === m.value}
                        onClick={() => {
                          setEditSplitMethod(m.value);
                          setSplitEdited(true);
                        }}
                        className={`segmented-item px-2 py-1.5 text-xs transition-all ${
                          editSplitMethod === m.value
                            ? 'segmented-item-active'
                            : 'text-secondary hover:text-primary'
                        }`}
                      >
                        {m.label}
                      </button>
                    ))}
                  </div>
                </div>

                {/* Participants & Shares */}
                <div className="space-y-2">
                  <p className="text-muted text-xs font-medium">
                    Participants ({activeShareParticipants.length})
                  </p>
                  <div className="flex flex-wrap gap-1.5">
                    {editShares.map((participant) => (
                      <button
                        key={participant.userId}
                        type="button"
                        aria-label={`Toggle participant ${participant.displayName}`}
                        aria-pressed={participant.selected}
                        onClick={() => {
                          if (participant.selected && activeShareParticipants.length <= 1) return;
                          setEditShares((prev) =>
                            prev.map((s) =>
                              s.userId === participant.userId ? { ...s, selected: !s.selected } : s
                            )
                          );
                          setSplitEdited(true);
                        }}
                        className={`flex items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-medium transition-colors ${
                          participant.selected
                            ? 'bg-[rgb(var(--color-accent))] text-white'
                            : 'bg-tertiary text-secondary'
                        }`}
                      >
                        <Avatar
                          src={participant.avatarUrl}
                          name={participant.displayName}
                          size={18}
                        />
                        {participant.displayName}
                      </button>
                    ))}
                  </div>

                  {editSplitMethod === 'equal' && computedSharePreview && (
                    <div className="space-y-1 pt-1">
                      {computedSharePreview.map((share) => {
                        const label =
                          editShares.find((s) => s.userId === share.userId)?.displayName ??
                          share.userId;
                        return (
                          <div key={share.userId} className="flex justify-between text-xs">
                            <span className="text-primary">{label}</span>
                            <span className="text-secondary font-semibold tabular-nums">
                              {formatINR(share.amountPaise)}
                            </span>
                          </div>
                        );
                      })}
                    </div>
                  )}

                  {(editSplitMethod === 'unequal' || editSplitMethod === 'manual') && (
                    <div className="space-y-2 pt-1">
                      {activeShareParticipants.map((participant) => (
                        <div key={participant.userId} className="flex items-center gap-2">
                          <span className="text-primary min-w-0 flex-1 truncate text-sm">
                            {participant.displayName}
                          </span>
                          <AmountExpressionInput
                            compact
                            wrapperClassName="w-32"
                            className="text-sm"
                            value={participant.amountStr}
                            onChange={(val) => {
                              const paise = evaluateAmountExpression(val).paise ?? 0;
                              setEditShares((prev) =>
                                prev.map((s) =>
                                  s.userId === participant.userId
                                    ? { ...s, amountStr: val, amountPaise: paise }
                                    : s
                                )
                              );
                              setSplitEdited(true);
                            }}
                            aria-label={`Share amount for ${participant.displayName}`}
                            placeholder="0.00"
                          />
                        </div>
                      ))}
                      <p
                        className={`text-right text-xs tabular-nums ${
                          editCustomShareSumPaise === newAmount && newAmount > 0
                            ? 'text-[rgb(var(--color-positive))]'
                            : 'text-[rgb(var(--color-negative))]'
                        }`}
                      >
                        Shares: {formatINR(editCustomShareSumPaise)} of {formatINR(newAmount)}
                      </p>
                    </div>
                  )}

                  {editSplitMethod === 'percentage' && (
                    <div className="space-y-2 pt-1">
                      {activeShareParticipants.map((participant) => (
                        <div key={participant.userId} className="flex items-center gap-2">
                          <span className="text-primary min-w-0 flex-1 truncate text-sm">
                            {participant.displayName}
                          </span>
                          <div className="relative w-24">
                            <input
                              type="number"
                              inputMode="decimal"
                              min="0"
                              max="100"
                              step="0.01"
                              aria-label={`Percentage for ${participant.displayName}`}
                              value={
                                participant.percentage !== undefined &&
                                Number.isFinite(participant.percentage)
                                  ? participant.percentage
                                  : ''
                              }
                              onChange={(e) => {
                                const parsed =
                                  e.target.value === '' ? undefined : parseFloat(e.target.value);
                                setEditShares((prev) =>
                                  prev.map((s) =>
                                    s.userId === participant.userId
                                      ? {
                                          ...s,
                                          percentage:
                                            parsed !== undefined && Number.isFinite(parsed)
                                              ? parsed
                                              : undefined,
                                        }
                                      : s
                                  )
                                );
                                setSplitEdited(true);
                              }}
                              className="input pr-6 text-sm"
                              placeholder="0"
                            />
                            <span className="text-muted absolute top-1/2 right-2 -translate-y-1/2 text-xs">
                              %
                            </span>
                          </div>
                        </div>
                      ))}
                      <div className="flex items-center justify-between">
                        {editPctRemaining > 0.0001 ? (
                          <button
                            type="button"
                            onClick={handleAutoFillEditedPercentage}
                            className="chip text-xs font-semibold text-[rgb(var(--color-accent))]"
                          >
                            Auto-fill remaining ({editPctRemaining.toFixed(1)}%)
                          </button>
                        ) : (
                          <span />
                        )}
                        <p
                          className={`text-right text-xs tabular-nums ${
                            editPctMatches100
                              ? 'text-[rgb(var(--color-positive))]'
                              : 'text-[rgb(var(--color-negative))]'
                          }`}
                        >
                          {editPctSum.toFixed(1)}% of 100%
                        </p>
                      </div>
                    </div>
                  )}

                  {editSplitMethod === 'shares' && (
                    <div className="space-y-2 pt-1">
                      {activeShareParticipants.map((participant) => (
                        <div key={participant.userId} className="flex items-center gap-2">
                          <span className="text-primary min-w-0 flex-1 truncate text-sm">
                            {participant.displayName}
                          </span>
                          <div className="flex items-center gap-1">
                            <button
                              type="button"
                              aria-label={`Decrease shares for ${participant.displayName}`}
                              onClick={() => {
                                setEditShares((prev) =>
                                  prev.map((s) =>
                                    s.userId === participant.userId
                                      ? {
                                          ...s,
                                          shareWeight: Math.max(0.5, (s.shareWeight ?? 1) - 0.5),
                                        }
                                      : s
                                  )
                                );
                                setSplitEdited(true);
                              }}
                              className="bg-tertiary text-secondary flex h-8 w-8 items-center justify-center rounded-full"
                            >
                              <Minus size={14} />
                            </button>
                            <span className="text-primary w-8 text-center text-sm font-semibold tabular-nums">
                              {participant.shareWeight ?? 1}
                            </span>
                            <button
                              type="button"
                              aria-label={`Increase shares for ${participant.displayName}`}
                              onClick={() => {
                                setEditShares((prev) =>
                                  prev.map((s) =>
                                    s.userId === participant.userId
                                      ? { ...s, shareWeight: (s.shareWeight ?? 1) + 0.5 }
                                      : s
                                  )
                                );
                                setSplitEdited(true);
                              }}
                              className="bg-tertiary text-secondary flex h-8 w-8 items-center justify-center rounded-full"
                            >
                              <Plus size={14} />
                            </button>
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            )}
          </div>
        ) : (
          <p className="text-muted text-xs">
            Itemized expenses cannot change split allocations here.
          </p>
        )}

        {!splitEdited && amountChanged && original.split_method === 'equal' && (
          <div className="rounded-lg border border-[rgb(var(--color-positive)/0.2)] bg-[rgb(var(--color-positive)/0.08)] p-3">
            <p className="text-xs text-[rgb(var(--color-positive))] tabular-nums">
              ✓ Amount changed — participant shares will be automatically recalculated using equal
              split ({participantCount} participant{participantCount !== 1 ? 's' : ''}). New share:{' '}
              {participantCount === 0
                ? '—'
                : equalRemainder === 0
                  ? `${formatINR(equalBasePaise)} each.`
                  : `${formatINR(equalBasePaise)}–${formatINR(equalBasePaise + 1)} each (${equalRemainder} get${equalRemainder === 1 ? 's' : ''} ${formatINR(equalBasePaise + 1)}).`}
            </p>
          </div>
        )}

        {!splitEdited && isMultiPayer && (
          <div className="rounded-lg border border-[rgb(var(--color-pending)/0.3)] bg-[rgb(var(--color-pending)/0.08)] p-3">
            <p className="text-xs font-medium text-[rgb(var(--color-pending))]">
              {amountChanged
                ? `⚠ Multi-payer expense: changing the total will proportionally rescale all ${original.expense_payers.length} payers' contributions to ${formatINR(newAmount)}.`
                : `ℹ Multi-payer expense (${original.expense_payers.length} payers): payer contributions stay unchanged unless the total amount changes.`}
            </p>
          </div>
        )}

        {!splitEdited && amountChanged && isNonEqualSplit && (
          <div className="rounded-lg border border-[rgb(var(--color-negative)/0.2)] bg-[rgb(var(--color-negative)/0.08)] p-3">
            <p className="text-xs text-[rgb(var(--color-negative))]">
              ⚠ This expense uses a "{original.split_method}" split. Open "Edit payers & split"
              above to update shares for {formatINR(newAmount)}, or restore{' '}
              {formatINR(original.amount_paise)}.
            </p>
          </div>
        )}

        <div className="chrome-footer sticky bottom-0 z-20 -mx-4 border-t border-[var(--surface-glass-border)] px-4 pt-3.5 pb-[calc(1rem+env(safe-area-inset-bottom))]">
          <button
            type="button"
            onClick={() => void handleSave()}
            className="btn-primary w-full rounded-2xl"
            disabled={saving || !canSave}
          >
            {saving ? <Spinner size={18} /> : null}
            Save changes
          </button>
        </div>
      </div>
    </div>
  );
}
