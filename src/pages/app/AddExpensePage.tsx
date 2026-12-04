import { useState, useEffect, useCallback, useRef, useMemo } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import Decimal from 'decimal.js';
import {
  Plus,
  Minus,
  X,
  ChevronDown,
  Calendar,
  Tag,
  StickyNote,
  Users,
  CheckCircle2,
  Search,
  Sparkles,
  WifiOff,
  Camera,
  Repeat,
  FileText,
} from 'lucide-react';
import { useAuth } from '../../context/AuthContext';
import { supabase, db } from '../../lib/supabase';
import {
  equalSplit,
  unequalSplit,
  percentageSplit,
  sharesSplit,
  adjustmentSplit,
  itemizedSplit,
  calculateItemizedWithExtras,
  validateMultiplePayers,
} from '../../lib/splits';
import { evaluateAmountExpression, formatINR } from '../../lib/money';
import { validateReceiptFile, compressReceiptImage } from '../../lib/receiptImage';
import { parseReceiptText } from '../../lib/receiptParser';
import { PageHeader } from '../../components/layout/PageHeader';
import { Avatar } from '../../components/ui/Avatar';
import { Spinner } from '../../components/ui/Spinner';
import { ErrorMessage } from '../../components/ui/ErrorMessage';
import { SheetDialog } from '../../components/ui/SheetDialog';
import { AmountExpressionInput } from '../../components/ui/AmountExpressionInput';
import { checkQueueWarning, queueOfflineOperation } from '../../lib/offlineQueue';
import { CacheKey, invalidateLedgerCaches, readCache } from '../../lib/pageCache';
import { consumeRateLimit, formatRateLimitMessage, RATE_LIMITS } from '../../lib/rateLimiter';
import { toSafeErrorMessage } from '../../lib/errorMessages';
import type { Profile, Group, GroupMember, RecurringFrequency } from '../../types';
import { addDays, addMonths, addYears, format, parseISO } from 'date-fns';

type SplitMethod = 'equal' | 'unequal' | 'percentage' | 'shares' | 'adjustment' | 'itemized';

const ExpenseDecimal = Decimal.clone({ precision: 60, rounding: Decimal.ROUND_HALF_UP });
const AllocDecimal = Decimal.clone({ precision: 60, rounding: Decimal.ROUND_FLOOR });
const MAX_EXPENSE_PAISE = 100_000_000_000;

const SPLIT_METHODS: { value: SplitMethod; label: string }[] = [
  { value: 'equal', label: 'Equal' },
  { value: 'unequal', label: 'Custom' },
  { value: 'percentage', label: 'Percentages' },
  { value: 'shares', label: 'Shares' },
  { value: 'adjustment', label: '+/- Adjust' },
  { value: 'itemized', label: 'By items' },
];

const RECURRING_FREQUENCIES: { value: RecurringFrequency; label: string }[] = [
  { value: 'weekly', label: 'Weekly' },
  { value: 'biweekly', label: 'Biweekly' },
  { value: 'monthly', label: 'Monthly' },
  { value: 'yearly', label: 'Yearly' },
];

const CATEGORIES = [
  'Food & Drink',
  'Transport',
  'Accommodation',
  'Entertainment',
  'Shopping',
  'Utilities',
  'Healthcare',
  'Travel',
  'Other',
];

const QUICK_AMOUNTS = [100, 250, 500] as const;

const QUICK_TITLES: { label: string; category: string }[] = [
  { label: 'Dinner', category: 'Food & Drink' },
  { label: 'Cab', category: 'Transport' },
  { label: 'Groceries', category: 'Shopping' },
  { label: 'Coffee', category: 'Food & Drink' },
  { label: 'Rent', category: 'Accommodation' },
];

const QUICK_GST_PERCENTS = [5, 12, 18] as const;

interface Participant {
  userId: string;
  profile: Profile;
  amountPaise?: number;
  amountStr?: string;
  percentage?: number;
  shares?: number;
  adjustmentStr?: string;
  adjustmentPaise?: number;
}

interface LineItem {
  id: string;
  name: string;
  quantity: number;
  quantityStr?: string;
  unitPriceStr: string;
  participants: { userId: string; amountPaise: number; amountStr?: string }[];
}

interface FriendRequestRow {
  sender_id: string;
  receiver_id: string;
}

interface CachedFriendsPayload {
  friends: Array<{ profile: Profile }>;
}

interface CachedGroupDetailPayload {
  group: Group;
  members: Array<GroupMember & { profile: Profile }>;
}

function computeLineItemTotalPaise(unitPricePaise: number, quantity: number): number {
  if (unitPricePaise <= 0 || !Number.isFinite(quantity) || quantity <= 0) return 0;
  const total = new ExpenseDecimal(unitPricePaise)
    .times(quantity.toString())
    .toDecimalPlaces(0, Decimal.ROUND_HALF_UP);
  if (!total.isFinite() || total.gt(MAX_EXPENSE_PAISE)) return 0;
  return total.toNumber();
}

function formatPaiseForInput(paise: number): string {
  if (paise <= 0) return '';
  return paise % 100 === 0 ? String(paise / 100) : (paise / 100).toFixed(2);
}

/** Parse signed rupee adjustment string (e.g. "+50", "-20", "15.50") into integer paise. */
function parseSignedAdjustmentPaise(raw: string): number | null {
  const trimmed = raw.trim();
  if (trimmed === '') return 0;
  let sign = 1;
  let rest = trimmed;
  if (rest.startsWith('-')) {
    sign = -1;
    rest = rest.slice(1).trim();
  } else if (rest.startsWith('+')) {
    rest = rest.slice(1).trim();
  }
  if (rest === '') return null;
  const { paise } = evaluateAmountExpression(rest);
  if (paise === null) return null;
  return sign * paise;
}

/** Compute the next recurring execution date from the initial bill date. */
function computeNextRunDate(baseDateStr: string, frequency: RecurringFrequency): string {
  const baseDate = /^\d{4}-\d{2}-\d{2}$/.test(baseDateStr) ? parseISO(baseDateStr) : new Date();
  switch (frequency) {
    case 'weekly':
      return format(addDays(baseDate, 7), 'yyyy-MM-dd');
    case 'biweekly':
      return format(addDays(baseDate, 14), 'yyyy-MM-dd');
    case 'monthly':
      return format(addMonths(baseDate, 1), 'yyyy-MM-dd');
    case 'yearly':
      return format(addYears(baseDate, 1), 'yyyy-MM-dd');
  }
}

function allocateProportionallyLocal(totalPaise: number, weights: number[]): number[] {
  if (totalPaise <= 0 || weights.length === 0) return weights.map(() => 0);
  const decimalWeights = weights.map((w) => new AllocDecimal(w.toString()));
  const totalWeight = decimalWeights.reduce((sum, w) => sum.plus(w), new AllocDecimal(0));
  if (!totalWeight.isFinite() || totalWeight.lte(0)) return weights.map(() => 0);

  const total = new AllocDecimal(totalPaise);
  const bases = decimalWeights.map((w) => total.times(w).dividedToIntegerBy(totalWeight));
  const remainders = decimalWeights.map((w) => total.times(w).mod(totalWeight));
  const amounts = bases.map((b) => b.toNumber());
  const remainder = totalPaise - amounts.reduce((a, b) => a + b, 0);
  const order = remainders
    .map((fraction, index) => ({ index, fraction }))
    .sort((a, b) => b.fraction.comparedTo(a.fraction) || a.index - b.index);
  for (let i = 0; i < remainder; i++) {
    const idx = order[i]?.index;
    if (idx !== undefined) amounts[idx] = (amounts[idx] ?? 0) + 1;
  }
  return amounts;
}

function dedupeProfiles(list: Profile[]): Profile[] {
  const seen = new Set<string>();
  const result: Profile[] = [];
  for (const item of list) {
    if (!item?.id || seen.has(item.id)) continue;
    seen.add(item.id);
    result.push(item);
  }
  return result;
}

interface ItemizedPayloadLine {
  name: string;
  quantity: number;
  unit_price_paise: number;
  total_paise: number;
  item_type: 'item' | 'discount' | 'tax' | 'tip';
  sort_order: number;
  allocations: { userId: string; amountPaise: number }[];
}

interface ItemizedComputationResult {
  result: ReturnType<typeof calculateItemizedWithExtras> | null;
  error: string | null;
  itemPayloads: ItemizedPayloadLine[];
}

const EMPTY_ITEMIZED_COMPUTATION: ItemizedComputationResult = {
  result: null,
  error: null,
  itemPayloads: [],
};

function computeItemizedWithExtrasPayloads(params: {
  participants: Participant[];
  participantMap: Map<string, Participant>;
  lineItems: LineItem[];
  discountStr: string;
  taxStr: string;
  taxMode: 'percent' | 'paise';
  tipStr: string;
  tipMode: 'paise' | 'percent';
  applyTaxBeforeDiscount: boolean;
}): ItemizedComputationResult {
  const {
    participants,
    participantMap,
    lineItems,
    discountStr,
    taxStr,
    taxMode,
    tipStr,
    tipMode,
    applyTaxBeforeDiscount,
  } = params;

  if (participants.length === 0) {
    return { result: null, error: 'Select at least one participant.', itemPayloads: [] };
  }

  const participantIds = participants.map((p) => p.userId);
  const parsedItems: Array<{
    name: string;
    quantity: number;
    unitPricePaise: number;
    totalPaise: number;
    participants: { userId: string; amountPaise: number }[];
  }> = [];

  for (const item of lineItems) {
    const unitEval = evaluateAmountExpression(item.unitPriceStr);
    if (
      !item.name.trim() ||
      unitEval.paise === null ||
      unitEval.paise <= 0 ||
      !Number.isFinite(item.quantity) ||
      item.quantity <= 0
    ) {
      return EMPTY_ITEMIZED_COMPUTATION;
    }
    const total = computeLineItemTotalPaise(unitEval.paise, item.quantity);
    if (total <= 0) {
      return EMPTY_ITEMIZED_COMPUTATION;
    }
    const validParticipants = item.participants.filter((p) => participantMap.has(p.userId));
    if (validParticipants.length === 0) {
      return EMPTY_ITEMIZED_COMPUTATION;
    }
    parsedItems.push({
      name: item.name.trim(),
      quantity: item.quantity,
      unitPricePaise: unitEval.paise,
      totalPaise: total,
      participants: validParticipants.map((p) => ({
        userId: p.userId,
        amountPaise: p.amountPaise,
      })),
    });
  }

  const discountEval =
    discountStr.trim() === '' ? { paise: 0 } : evaluateAmountExpression(discountStr);
  if (discountEval.paise === null) {
    return { result: null, error: 'Discount amount is invalid.', itemPayloads: [] };
  }

  let taxInput: { taxPercent?: number; taxPaise?: number } = {};
  if (taxStr.trim() !== '') {
    if (taxMode === 'percent') {
      const pct = Number(taxStr);
      if (!Number.isFinite(pct) || pct < 0 || pct > 100) {
        return {
          result: null,
          error: 'Tax percentage must be between 0 and 100.',
          itemPayloads: [],
        };
      }
      taxInput = { taxPercent: pct };
    } else {
      const taxEval = evaluateAmountExpression(taxStr);
      if (taxEval.paise === null) {
        return { result: null, error: 'Tax amount is invalid.', itemPayloads: [] };
      }
      taxInput = { taxPaise: taxEval.paise };
    }
  }

  let tipInput: { tipPercent?: number; tipPaise?: number } = {};
  if (tipStr.trim() !== '') {
    if (tipMode === 'percent') {
      const pct = Number(tipStr);
      if (!Number.isFinite(pct) || pct < 0 || pct > 100) {
        return {
          result: null,
          error: 'Tip percentage must be between 0 and 100.',
          itemPayloads: [],
        };
      }
      tipInput = { tipPercent: pct };
    } else {
      const tipEval = evaluateAmountExpression(tipStr);
      if (tipEval.paise === null) {
        return { result: null, error: 'Tip amount is invalid.', itemPayloads: [] };
      }
      tipInput = { tipPaise: tipEval.paise };
    }
  }

  try {
    const extrasResult = calculateItemizedWithExtras({
      items: parsedItems.map((i) => ({
        name: i.name,
        totalPaise: i.totalPaise,
        participants: i.participants,
      })),
      participantIds,
      discountPaise: discountEval.paise,
      ...taxInput,
      ...tipInput,
      applyTaxBeforeDiscount,
    });

    if (extrasResult.grandTotalPaise > MAX_EXPENSE_PAISE) {
      return { result: null, error: 'Total exceeds maximum allowed limit.', itemPayloads: [] };
    }

    const baseSplit = itemizedSplit(extrasResult.itemSubtotalPaise, parsedItems);
    const itemSubtotalByUser = new Map(baseSplit.allocations.map((a) => [a.userId, a.amountPaise]));
    const itemShares = participantIds.map((id) => itemSubtotalByUser.get(id) ?? 0);

    const discountShares =
      extrasResult.discountPaise > 0
        ? allocateProportionallyLocal(extrasResult.discountPaise, itemShares)
        : participantIds.map(() => 0);
    const discountedShares = participantIds.map((_, i) => itemShares[i]! - discountShares[i]!);
    const taxWeights = applyTaxBeforeDiscount ? itemShares : discountedShares;
    const taxShares =
      extrasResult.taxPaise > 0
        ? allocateProportionallyLocal(extrasResult.taxPaise, taxWeights)
        : participantIds.map(() => 0);
    const tipShares =
      extrasResult.tipPaise > 0
        ? allocateProportionallyLocal(extrasResult.tipPaise, discountedShares)
        : participantIds.map(() => 0);

    const itemPayloads: ItemizedPayloadLine[] = parsedItems.map((item, sort_order) => ({
      name: item.name,
      quantity: item.quantity,
      unit_price_paise: item.unitPricePaise,
      total_paise: item.totalPaise,
      item_type: 'item',
      sort_order,
      allocations: item.participants,
    }));

    if (extrasResult.discountPaise > 0) {
      const discountAllocations = participantIds
        .map((userId, i) => ({ userId, amountPaise: -discountShares[i]! }))
        .filter((a) => a.amountPaise < 0);
      itemPayloads.push({
        name: 'Discount',
        quantity: 1,
        unit_price_paise: -extrasResult.discountPaise,
        total_paise: -extrasResult.discountPaise,
        item_type: 'discount',
        sort_order: itemPayloads.length,
        allocations: discountAllocations,
      });
    }

    if (extrasResult.taxPaise > 0) {
      const taxAllocations = participantIds
        .map((userId, i) => ({ userId, amountPaise: taxShares[i]! }))
        .filter((a) => a.amountPaise > 0);
      itemPayloads.push({
        name:
          taxMode === 'percent' && taxStr.trim() ? `Tax / GST (${taxStr.trim()}%)` : 'Tax / GST',
        quantity: 1,
        unit_price_paise: extrasResult.taxPaise,
        total_paise: extrasResult.taxPaise,
        item_type: 'tax',
        sort_order: itemPayloads.length,
        allocations: taxAllocations,
      });
    }

    if (extrasResult.tipPaise > 0) {
      const tipAllocations = participantIds
        .map((userId, i) => ({ userId, amountPaise: tipShares[i]! }))
        .filter((a) => a.amountPaise > 0);
      itemPayloads.push({
        name:
          tipMode === 'percent' && tipStr.trim()
            ? `Tip / Service Charge (${tipStr.trim()}%)`
            : 'Tip / Service Charge',
        quantity: 1,
        unit_price_paise: extrasResult.tipPaise,
        total_paise: extrasResult.tipPaise,
        item_type: 'tip',
        sort_order: itemPayloads.length,
        allocations: tipAllocations,
      });
    }

    return { result: extrasResult, error: null, itemPayloads };
  } catch (err) {
    return {
      result: null,
      error: err instanceof Error ? err.message : 'Check itemized inputs.',
      itemPayloads: [],
    };
  }
}

export function AddExpensePage() {
  const { user, profile } = useAuth();
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const groupIdParam = searchParams.get('groupId');
  const friendIdParam = searchParams.get('friendId');

  const [selectedGroupId, setSelectedGroupId] = useState<string | null>(groupIdParam);
  const [availableGroups, setAvailableGroups] = useState<Group[]>([]);
  const [step, setStep] = useState<'basic' | 'split'>('basic');
  const [splitMethod, setSplitMethod] = useState<SplitMethod>('equal');
  const [participants, setParticipants] = useState<Participant[]>([]);
  const [participantQuery, setParticipantQuery] = useState('');
  const [payers, setPayers] = useState<{ userId: string; profile: Profile; amountStr: string }[]>(
    []
  );
  const [lineItems, setLineItems] = useState<LineItem[]>([
    { id: crypto.randomUUID(), name: '', quantity: 1, unitPriceStr: '', participants: [] },
  ]);

  // Itemized extras state (discount, GST/tax, tip/service charge)
  const [discountStr, setDiscountStr] = useState('');
  const [taxStr, setTaxStr] = useState('');
  const [taxMode, setTaxMode] = useState<'percent' | 'paise'>('percent');
  const [tipStr, setTipStr] = useState('');
  const [tipMode, setTipMode] = useState<'paise' | 'percent'>('paise');
  const [applyTaxBeforeDiscount, setApplyTaxBeforeDiscount] = useState(false);

  const [availableProfiles, setAvailableProfiles] = useState<Profile[]>([]);
  const [_group, setGroup] = useState<Group | null>(null);
  const [contactsLoading, setContactsLoading] = useState(true);
  const [contactsError, setContactsError] = useState<string | null>(null);
  const [usingOfflineCache, setUsingOfflineCache] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [amountStr, setAmountStr] = useState('');
  const [title, setTitle] = useState('');
  const [expenseDate, setExpenseDate] = useState(format(new Date(), 'yyyy-MM-dd'));
  const [category, setCategory] = useState('');
  const [autoCategoryFromQuickTitle, setAutoCategoryFromQuickTitle] = useState(false);
  const [notes, setNotes] = useState('');
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [showConfirmModal, setShowConfirmModal] = useState(false);

  // Smart receipt text paste state
  const [showReceiptPaste, setShowReceiptPaste] = useState(false);
  const [receiptPasteText, setReceiptPasteText] = useState('');
  const [receiptParseFeedback, setReceiptParseFeedback] = useState<string | null>(null);

  // Receipt photo attachment state
  const [receiptFile, setReceiptFile] = useState<File | null>(null);
  const [receiptPreviewUrl, setReceiptPreviewUrl] = useState<string | null>(null);
  const [receiptError, setReceiptError] = useState<string | null>(null);

  // Recurring bill state
  const [repeatEnabled, setRepeatEnabled] = useState(false);
  const [repeatFrequency, setRepeatFrequency] = useState<RecurringFrequency>('monthly');

  const submissionKey = useRef<{ fingerprint: string; key: string } | null>(null);
  const [queueWarning, setQueueWarning] = useState<string | null>(null);
  const [submissionSuccess, setSubmissionSuccess] = useState<{
    id: string;
    title: string;
    totalPaise: number;
    userSharePaise: number;
    isPendingApproval: boolean;
    isOfflineQueued?: boolean;
    receiptUploaded?: boolean;
    receiptWarning?: string;
    recurringScheduled?: { frequency: RecurringFrequency; nextRunDate: string };
    recurringWarning?: string;
  } | null>(null);

  useEffect(() => {
    if (!receiptFile || typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') {
      setReceiptPreviewUrl(null);
      return;
    }
    const url = URL.createObjectURL(receiptFile);
    setReceiptPreviewUrl(url);
    return () => {
      if (typeof URL.revokeObjectURL === 'function') {
        URL.revokeObjectURL(url);
      }
    };
  }, [receiptFile]);

  useEffect(() => {
    setSelectedGroupId(groupIdParam);
  }, [groupIdParam]);

  const baseTotalPaise = useMemo(() => evaluateAmountExpression(amountStr).paise ?? 0, [amountStr]);

  useEffect(() => {
    if (!user?.id || navigator.onLine) {
      setQueueWarning(null);
      return;
    }
    void checkQueueWarning(user.id).then((state) => {
      if (state.isApproachingLimit && state.message) {
        setQueueWarning(state.message);
      }
    });
  }, [user?.id]);

  const contactsRequestRef = useRef(0);

  const loadContacts = useCallback(async () => {
    const requestId = ++contactsRequestRef.current;
    if (!user || !profile) {
      setContactsLoading(false);
      setContactsError(
        user
          ? 'Your profile could not be loaded. Refresh the page or try again.'
          : 'Sign in before adding an expense.'
      );
      return;
    }
    setContactsLoading(true);
    setContactsError(null);
    setUsingOfflineCache(false);

    const applyPersonalDefaults = (profiles: Profile[]) => {
      const deduped = dedupeProfiles(profiles);
      setAvailableProfiles(deduped);
      const friendCount = deduped.filter((p) => p.id !== user.id).length;

      if (friendIdParam) {
        const friendProf = deduped.find((p) => p.id === friendIdParam);
        if (friendProf) {
          setParticipants([
            { userId: user.id, profile },
            { userId: friendProf.id, profile: friendProf },
          ]);
        } else {
          setParticipants(
            friendCount <= 4
              ? deduped.map((p) => ({ userId: p.id, profile: p }))
              : [{ userId: user.id, profile }]
          );
        }
      } else if (friendCount <= 4) {
        setParticipants(deduped.map((p) => ({ userId: p.id, profile: p })));
      } else {
        setParticipants([{ userId: user.id, profile }]);
      }
      setPayers([{ userId: user.id, profile, amountStr: '' }]);
    };

    try {
      const isOnline = typeof navigator === 'undefined' || navigator.onLine !== false;

      if (selectedGroupId) {
        if (isOnline) {
          const [groupResult, memberResult] = await Promise.all([
            supabase.from('groups').select('*').eq('id', selectedGroupId).single(),
            supabase
              .from('group_members')
              .select(
                'user_id, profiles!group_members_user_id_fkey (id, username, display_name, avatar_url)'
              )
              .eq('group_id', selectedGroupId)
              .is('removed_at', null),
          ]);
          if (requestId !== contactsRequestRef.current) return;
          const groupData = groupResult.data as unknown as Group | null;
          const memberData = memberResult.data as unknown as Array<{ profiles: Profile }> | null;
          if (!groupResult.error && !memberResult.error && groupData) {
            setGroup(groupData);
            const profiles = dedupeProfiles(
              (memberData ?? []).map((m) => m.profiles).filter(Boolean)
            );
            setAvailableProfiles(profiles);
            setParticipants(profiles.map((p) => ({ userId: p.id, profile: p })));
            const selfInGroup = profiles.find((p) => p.id === user.id);
            const defaultPayer = selfInGroup ?? profiles[0] ?? profile;
            setPayers(
              defaultPayer
                ? [{ userId: defaultPayer.id, profile: defaultPayer, amountStr: '' }]
                : []
            );
            setLineItems((prev) =>
              prev.map((item) => ({
                ...item,
                participants: item.participants.filter((ip) =>
                  profiles.some((p) => p.id === ip.userId)
                ),
              }))
            );
            return;
          }
        }

        const cachedGroup = readCache<CachedGroupDetailPayload>(
          user.id,
          CacheKey.groupDetail(selectedGroupId)
        );
        if (cachedGroup.data?.group && Array.isArray(cachedGroup.data.members)) {
          const cachedProfiles = dedupeProfiles(
            cachedGroup.data.members.map((m) => m.profile).filter(Boolean)
          );
          if (cachedProfiles.length > 0) {
            setGroup(cachedGroup.data.group);
            setAvailableProfiles(cachedProfiles);
            setParticipants(cachedProfiles.map((p) => ({ userId: p.id, profile: p })));
            const selfInGroup = cachedProfiles.find((p) => p.id === user.id);
            const defaultPayer = selfInGroup ?? cachedProfiles[0] ?? profile;
            setPayers(
              defaultPayer
                ? [{ userId: defaultPayer.id, profile: defaultPayer, amountStr: '' }]
                : []
            );
            setUsingOfflineCache(true);
            return;
          }
        }

        throw new Error('Group members could not be loaded. Check access and try again.');
      }

      // Personal / Friends flow (also load groups for inline group switcher when !groupIdParam)
      setGroup(null);

      if (!groupIdParam) {
        if (isOnline) {
          try {
            const { data: gmRows, error: gmErr } = await supabase
              .from('group_members')
              .select('groups!inner (*)')
              .eq('user_id', user.id)
              .is('removed_at', null);
            if (!gmErr && Array.isArray(gmRows)) {
              const groups = (gmRows as unknown as Array<{ groups: Group | null }>)
                .map((r) => r.groups)
                .filter((g): g is Group => g !== null && !g.archived_at);
              setAvailableGroups(groups);
            } else {
              const cachedGroups = readCache<Group[]>(user.id, CacheKey.groupsList);
              if (cachedGroups.data)
                setAvailableGroups(cachedGroups.data.filter((g) => !g.archived_at));
            }
          } catch {
            const cachedGroups = readCache<Group[]>(user.id, CacheKey.groupsList);
            if (cachedGroups.data)
              setAvailableGroups(cachedGroups.data.filter((g) => !g.archived_at));
          }
        } else {
          const cachedGroups = readCache<Group[]>(user.id, CacheKey.groupsList);
          if (cachedGroups.data)
            setAvailableGroups(cachedGroups.data.filter((g) => !g.archived_at));
        }
      }

      if (isOnline) {
        const { data: requestsRaw, error: requestsError } = await supabase
          .from('friend_requests')
          .select('sender_id, receiver_id')
          .or(`sender_id.eq.${user.id},receiver_id.eq.${user.id}`)
          .eq('status', 'accepted');
        if (requestId !== contactsRequestRef.current) return;

        if (!requestsError) {
          const requests = (requestsRaw ?? []) as unknown as FriendRequestRow[];
          const friendIds = requests.map((r) =>
            r.sender_id === user.id ? r.receiver_id : r.sender_id
          );
          const allIds =
            friendIdParam && !friendIds.includes(friendIdParam)
              ? [...friendIds, friendIdParam]
              : friendIds;

          if (allIds.length === 0) {
            applyPersonalDefaults([profile]);
            return;
          }

          const { data, error: profileError } = await supabase
            .from('discoverable_profiles')
            .select('id, username, display_name, avatar_url')
            .in('id', allIds);
          if (requestId !== contactsRequestRef.current) return;

          if (!profileError) {
            applyPersonalDefaults([profile, ...((data ?? []) as unknown as Profile[])]);
            return;
          }
        }
      }

      // Offline or failed online friend lookup: fallback to cached friendsList
      const cachedFriends = readCache<CachedFriendsPayload>(user.id, CacheKey.friendsList);
      if (cachedFriends.data && Array.isArray(cachedFriends.data.friends)) {
        const cachedProfiles = cachedFriends.data.friends.map((f) => f.profile).filter(Boolean);
        setUsingOfflineCache(true);
        applyPersonalDefaults([profile, ...cachedProfiles]);
        return;
      }

      if (!isOnline) {
        setUsingOfflineCache(true);
        applyPersonalDefaults([profile]);
        return;
      }

      throw new Error('Friends could not be loaded. Please try again.');
    } catch (loadError) {
      if (requestId !== contactsRequestRef.current) return;
      setGroup(null);
      setAvailableProfiles([]);
      setParticipants([]);
      setPayers([]);
      setContactsError(
        loadError instanceof Error
          ? loadError.message
          : 'Participants could not be loaded. Please try again.'
      );
    } finally {
      if (requestId === contactsRequestRef.current) {
        setContactsLoading(false);
      }
    }
  }, [user, profile, selectedGroupId, groupIdParam, friendIdParam]);

  useEffect(() => {
    void loadContacts();
  }, [loadContacts]);

  const participantMap = useMemo(
    () => new Map(participants.map((p) => [p.userId, p])),
    [participants]
  );

  const filteredProfiles = useMemo(() => {
    const q = participantQuery.trim().toLowerCase();
    if (!q) return availableProfiles;
    return availableProfiles.filter(
      (p) =>
        p.display_name.toLowerCase().includes(q) ||
        (p.username && p.username.toLowerCase().includes(q))
    );
  }, [availableProfiles, participantQuery]);

  const toggleParticipant = (p: Profile) => {
    const removing = participants.some((x) => x.userId === p.id);
    setParticipants((prev) =>
      removing ? prev.filter((x) => x.userId !== p.id) : [...prev, { userId: p.id, profile: p }]
    );
    if (removing) {
      setLineItems((prev) =>
        prev.map((item) => ({
          ...item,
          participants: item.participants.filter((ip) => ip.userId !== p.id),
        }))
      );
    }
  };

  const togglePayer = (p: Profile) => {
    setPayers((prev) =>
      prev.some((x) => x.userId === p.id)
        ? prev.filter((x) => x.userId !== p.id)
        : [...prev, { userId: p.id, profile: p, amountStr: '' }]
    );
  };

  const distributeItemAmount = (item: LineItem, userIds: string[]) => {
    const unitPricePaise = evaluateAmountExpression(item.unitPriceStr).paise ?? 0;
    const total = computeLineItemTotalPaise(unitPricePaise, item.quantity);
    return total > 0 && userIds.length > 0
      ? equalSplit(total, userIds).allocations
      : userIds.map((userId) => ({ userId, amountPaise: 0 }));
  };

  const updateLineItem = (
    itemId: string,
    changes: Partial<Pick<LineItem, 'name' | 'quantity' | 'quantityStr' | 'unitPriceStr'>>
  ) => {
    setLineItems((previous) =>
      previous.map((item) => {
        if (item.id !== itemId) return item;
        const updated = { ...item, ...changes };
        if (!('quantity' in changes) && !('unitPriceStr' in changes)) return updated;
        return {
          ...updated,
          participants: distributeItemAmount(
            updated,
            item.participants.map((participant) => participant.userId)
          ),
        };
      })
    );
  };

  const toggleLineItemParticipant = (itemId: string, userId: string) => {
    setLineItems((previous) =>
      previous.map((item) => {
        if (item.id !== itemId) return item;
        const currentIds = item.participants.map((participant) => participant.userId);
        const nextIds = currentIds.includes(userId)
          ? currentIds.filter((currentId) => currentId !== userId)
          : [...currentIds, userId];
        return { ...item, participants: distributeItemAmount(item, nextIds) };
      })
    );
  };

  const setLineItemAllParticipants = (itemId: string, selectAll: boolean) => {
    const nextIds = selectAll ? participants.map((p) => p.userId) : [];
    setLineItems((previous) =>
      previous.map((item) =>
        item.id === itemId ? { ...item, participants: distributeItemAmount(item, nextIds) } : item
      )
    );
  };

  const updateLineItemAllocation = (
    itemId: string,
    userId: string,
    amountPaise: number,
    amountStr?: string
  ) => {
    setLineItems((previous) =>
      previous.map((item) =>
        item.id === itemId
          ? {
              ...item,
              participants: item.participants.map((participant) =>
                participant.userId === userId
                  ? { ...participant, amountPaise, amountStr }
                  : participant
              ),
            }
          : item
      )
    );
  };

  // Compute full itemized calculation with extras (memoized)
  const itemizedComputation = useMemo(
    () =>
      splitMethod === 'itemized'
        ? computeItemizedWithExtrasPayloads({
            participants,
            participantMap,
            lineItems,
            discountStr,
            taxStr,
            taxMode,
            tipStr,
            tipMode,
            applyTaxBeforeDiscount,
          })
        : EMPTY_ITEMIZED_COMPUTATION,
    [
      splitMethod,
      participants,
      participantMap,
      lineItems,
      discountStr,
      taxStr,
      taxMode,
      tipStr,
      tipMode,
      applyTaxBeforeDiscount,
    ]
  );

  const effectiveTotalPaise =
    splitMethod === 'itemized'
      ? (itemizedComputation.result?.grandTotalPaise ?? 0)
      : baseTotalPaise;

  const computeAllocationsFor = useCallback(
    (
      method: SplitMethod,
      targetTotalPaise: number
    ): { userId: string; amountPaise: number }[] | null => {
      if (targetTotalPaise <= 0 || participants.length === 0) return null;
      try {
        const ids = participants.map((p) => p.userId);
        switch (method) {
          case 'equal':
            return equalSplit(targetTotalPaise, ids).allocations;
          case 'unequal': {
            const assignments = participants.map((p) => ({
              userId: p.userId,
              amountPaise: p.amountPaise ?? 0,
            }));
            return unequalSplit(targetTotalPaise, assignments).allocations;
          }
          case 'percentage': {
            const assignments = participants.map((p) => ({
              userId: p.userId,
              percentage: p.percentage ?? 0,
            }));
            return percentageSplit(targetTotalPaise, assignments).allocations;
          }
          case 'shares': {
            const assignments = participants.map((p) => ({
              userId: p.userId,
              shares: p.shares ?? 1,
            }));
            return sharesSplit(targetTotalPaise, assignments).allocations;
          }
          case 'adjustment': {
            const assignments = participants.map((p) => {
              const adj =
                p.adjustmentStr !== undefined
                  ? parseSignedAdjustmentPaise(p.adjustmentStr)
                  : (p.adjustmentPaise ?? 0);
              return {
                userId: p.userId,
                adjustmentPaise: adj === null ? Number.NaN : adj,
              };
            });
            return adjustmentSplit(targetTotalPaise, assignments).allocations;
          }
          case 'itemized': {
            if (!itemizedComputation.result) return null;
            return participants.map((p) => ({
              userId: p.userId,
              amountPaise: itemizedComputation.result!.allocations.get(p.userId) ?? 0,
            }));
          }
        }
      } catch {
        return null;
      }
    },
    [participants, itemizedComputation.result]
  );

  const allocations = useMemo(() => {
    if (step === 'basic' && splitMethod !== 'equal') {
      return computeAllocationsFor('equal', baseTotalPaise);
    }
    return computeAllocationsFor(splitMethod, effectiveTotalPaise);
  }, [step, splitMethod, baseTotalPaise, effectiveTotalPaise, computeAllocationsFor]);

  const validatePayersForTotal = useCallback(
    (targetTotalPaise: number): { userId: string; amountPaise: number }[] | null => {
      if (payers.length === 0 || targetTotalPaise <= 0) return null;
      if (payers.length === 1) {
        return [{ userId: payers[0]!.userId, amountPaise: targetTotalPaise }];
      }
      try {
        const payerAmounts = payers.map((p) => ({
          userId: p.userId,
          amountPaise: evaluateAmountExpression(p.amountStr).paise ?? 0,
        }));
        validateMultiplePayers(targetTotalPaise, payerAmounts);
        return payerAmounts;
      } catch {
        return null;
      }
    },
    [payers]
  );

  const payerAllocatedSumPaise = useMemo(
    () => payers.reduce((sum, p) => sum + (evaluateAmountExpression(p.amountStr).paise ?? 0), 0),
    [payers]
  );

  const splitPayersEvenly = (targetTotalPaise: number) => {
    if (targetTotalPaise <= 0 || payers.length === 0) return;
    const even = equalSplit(
      targetTotalPaise,
      payers.map((p) => p.userId)
    ).allocations;
    const byId = new Map(even.map((a) => [a.userId, a.amountPaise]));
    setPayers((prev) =>
      prev.map((p) => ({
        ...p,
        amountStr: ((byId.get(p.userId) ?? 0) / 100).toFixed(2),
      }))
    );
  };

  // Live Net Impact for the current user
  const netImpactPaise = useMemo(() => {
    if (!user || effectiveTotalPaise <= 0 || !allocations) return null;
    const userShare = allocations.find((a) => a.userId === user.id)?.amountPaise ?? 0;
    let userPaid: number;
    if (payers.length === 1) {
      userPaid = payers[0]!.userId === user.id ? effectiveTotalPaise : 0;
    } else {
      const me = payers.find((p) => p.userId === user.id);
      userPaid = me ? (evaluateAmountExpression(me.amountStr).paise ?? 0) : 0;
    }
    return userPaid - userShare;
  }, [user, effectiveTotalPaise, allocations, payers]);

  const handleQuickAddAmount = (addRupees: number) => {
    const addPaise = addRupees * 100;
    const current = evaluateAmountExpression(amountStr);
    const nextPaise =
      amountStr.trim() === ''
        ? addPaise
        : current.paise !== null
          ? current.paise + addPaise
          : addPaise;
    if (nextPaise <= MAX_EXPENSE_PAISE) {
      setAmountStr(formatPaiseForInput(nextPaise));
    }
  };

  const handleQuickTitle = (item: { label: string; category: string }) => {
    setTitle(item.label);
    if (category === '' || autoCategoryFromQuickTitle) {
      setCategory(item.category);
      setAutoCategoryFromQuickTitle(true);
    }
  };

  const handleAutoFillUnequal = () => {
    if (effectiveTotalPaise <= 0 || participants.length === 0) return;
    const currentSum = participants.reduce((sum, p) => sum + (p.amountPaise ?? 0), 0);
    const remaining = effectiveTotalPaise - currentSum;
    if (remaining <= 0) return;
    const targetIdx = participants.findIndex(
      (p) => !p.amountStr?.trim() || (p.amountPaise ?? 0) === 0
    );
    const idx = targetIdx !== -1 ? targetIdx : participants.length - 1;
    setParticipants((prev) =>
      prev.map((p, i) => {
        if (i !== idx) return p;
        const nextPaise = (p.amountPaise ?? 0) + remaining;
        return {
          ...p,
          amountPaise: nextPaise,
          amountStr: (nextPaise / 100).toFixed(2),
        };
      })
    );
  };

  const handleAutoFillPercentage = () => {
    if (participants.length === 0) return;
    const currentSum = participants.reduce(
      (sum, p) => sum + (Number.isFinite(p.percentage) ? (p.percentage ?? 0) : 0),
      0
    );
    const remaining = Number((100 - currentSum).toFixed(2));
    if (remaining <= 0) return;
    const targetIdx = participants.findIndex(
      (p) => p.percentage === undefined || p.percentage === 0
    );
    const idx = targetIdx !== -1 ? targetIdx : participants.length - 1;
    setParticipants((prev) =>
      prev.map((p, i) => {
        if (i !== idx) return p;
        const nextPct = Number(((p.percentage ?? 0) + remaining).toFixed(2));
        return { ...p, percentage: nextPct };
      })
    );
  };

  const adjustmentValidationError = useMemo(() => {
    if (splitMethod !== 'adjustment' || effectiveTotalPaise <= 0 || participants.length === 0) {
      return null;
    }
    try {
      const assignments = participants.map((p) => {
        const adj =
          p.adjustmentStr !== undefined
            ? parseSignedAdjustmentPaise(p.adjustmentStr)
            : (p.adjustmentPaise ?? 0);
        if (adj === null) {
          throw new Error(`Enter a valid adjustment amount for ${p.profile.display_name}.`);
        }
        return { userId: p.userId, adjustmentPaise: adj };
      });
      adjustmentSplit(effectiveTotalPaise, assignments);
      return null;
    } catch (err) {
      return err instanceof Error ? err.message : 'Check adjustment amounts.';
    }
  }, [splitMethod, effectiveTotalPaise, participants]);

  const handleReceiptFileChange = (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0] ?? null;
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
    setReceiptFile(file);
  };

  const handleParseReceiptPaste = () => {
    setReceiptParseFeedback(null);
    const parsed = parseReceiptText(receiptPasteText);
    const hasExtras =
      (parsed.discountPaise ?? 0) > 0 ||
      (parsed.taxPercent ?? 0) > 0 ||
      (parsed.taxPaise ?? 0) > 0 ||
      (parsed.tipPercent ?? 0) > 0 ||
      (parsed.tipPaise ?? 0) > 0;

    if (parsed.items.length === 0 && !hasExtras) {
      setReceiptParseFeedback('No line items or bill totals detected. Check the pasted text.');
      return;
    }

    const participantIds = participants.map((p) => p.userId);
    if (parsed.items.length > 0) {
      const importedItems: LineItem[] = parsed.items.map((pi) => {
        const exactMatch =
          computeLineItemTotalPaise(pi.unitPricePaise, pi.quantity) === pi.totalPaise;
        const quantity = exactMatch ? pi.quantity : 1;
        const unitPricePaise = exactMatch ? pi.unitPricePaise : pi.totalPaise;
        const itemTotal = computeLineItemTotalPaise(unitPricePaise, quantity);
        const itemParticipants =
          itemTotal > 0 && participantIds.length > 0
            ? equalSplit(itemTotal, participantIds).allocations
            : [];
        return {
          id: crypto.randomUUID(),
          name: pi.name,
          quantity,
          quantityStr: String(quantity),
          unitPriceStr: formatPaiseForInput(unitPricePaise),
          participants: itemParticipants,
        };
      });
      setLineItems(importedItems);
    }

    setDiscountStr(
      parsed.discountPaise !== null && parsed.discountPaise > 0
        ? formatPaiseForInput(parsed.discountPaise)
        : ''
    );

    if (parsed.taxPercent !== null && parsed.taxPercent > 0) {
      setTaxMode('percent');
      setTaxStr(String(parsed.taxPercent));
    } else if (parsed.taxPaise !== null && parsed.taxPaise > 0) {
      setTaxMode('paise');
      setTaxStr(formatPaiseForInput(parsed.taxPaise));
    } else {
      setTaxStr('');
    }

    if (parsed.tipPercent !== null && parsed.tipPercent > 0) {
      setTipMode('percent');
      setTipStr(String(parsed.tipPercent));
    } else if (parsed.tipPaise !== null && parsed.tipPaise > 0) {
      setTipMode('paise');
      setTipStr(formatPaiseForInput(parsed.tipPaise));
    } else {
      setTipStr('');
    }

    setReceiptParseFeedback(
      `Imported ${parsed.items.length} item${parsed.items.length === 1 ? '' : 's'} from receipt text.`
    );
    setShowReceiptPaste(false);
  };

  const handleSave = async (methodOverride?: SplitMethod): Promise<boolean> => {
    if (!user || contactsLoading || contactsError) return false;
    const activeMethod = methodOverride ?? splitMethod;
    const targetTotalPaise =
      activeMethod === 'itemized'
        ? (itemizedComputation.result?.grandTotalPaise ?? 0)
        : baseTotalPaise;

    setError(null);
    if (!title.trim()) {
      setError('Please enter a title.');
      return false;
    }
    if (targetTotalPaise <= 0 || targetTotalPaise > MAX_EXPENSE_PAISE) {
      setError('Please enter a valid amount.');
      return false;
    }
    if (participants.length === 0) {
      setError('Select at least one participant.');
      return false;
    }

    const limitResult = consumeRateLimit('expenseCreate', RATE_LIMITS.expenseCreate, user.id);
    if (!limitResult.allowed) {
      setError(formatRateLimitMessage('expense submissions', limitResult.retryAfterSeconds));
      return false;
    }

    const computedAllocations = computeAllocationsFor(activeMethod, targetTotalPaise);
    if (!computedAllocations) {
      setError('Could not compute split. Check your inputs.');
      return false;
    }

    const payerAmounts = validatePayersForTotal(targetTotalPaise);
    if (!payerAmounts) {
      setError('Payer contributions do not add up to the expense total.');
      return false;
    }

    const expenseShares = computedAllocations.map((allocation) => ({
      ...allocation,
      percentage:
        activeMethod === 'percentage'
          ? (participantMap.get(allocation.userId)?.percentage ?? null)
          : null,
      shareWeight:
        activeMethod === 'shares' ? (participantMap.get(allocation.userId)?.shares ?? null) : null,
    }));

    const persistedSplitMethod = activeMethod === 'adjustment' ? 'manual' : activeMethod;

    const expenseInput = {
      title: title.trim(),
      amount_paise: targetTotalPaise,
      currency: 'INR',
      split_method: persistedSplitMethod,
      group_id: selectedGroupId,
      creator_id: user.id,
      expense_date: expenseDate,
      category: category || null,
      notes: notes || null,
    };

    const itemizedItems = activeMethod === 'itemized' ? itemizedComputation.itemPayloads : [];

    const fingerprint = JSON.stringify({
      expenseInput,
      payers: payerAmounts,
      shares: expenseShares,
      items: itemizedItems,
    });
    if (submissionKey.current?.fingerprint !== fingerprint) {
      submissionKey.current = {
        fingerprint,
        key: `exp-${user.id}-${Date.now()}-${crypto.randomUUID()}`,
      };
    }
    const idempotencyKey = submissionKey.current.key;

    setSaving(true);

    try {
      const userShare = computedAllocations.find((a) => a.userId === user.id)?.amountPaise ?? 0;
      const otherParticipants = participants.filter((p) => p.userId !== user.id);

      if (!navigator.onLine) {
        await queueOfflineOperation({
          type: 'create_expense',
          payload: {
            ...expenseInput,
            idempotency_key: idempotencyKey,
            payers: payerAmounts,
            shares: expenseShares,
            items: itemizedItems,
          },
          idempotencyKey,
        });
        setSubmissionSuccess({
          id: idempotencyKey,
          title: title.trim(),
          totalPaise: targetTotalPaise,
          userSharePaise: userShare,
          isPendingApproval: otherParticipants.length > 0,
          isOfflineQueued: true,
          receiptWarning: receiptFile
            ? 'Receipt photos cannot be queued offline. Edit this expense once online to attach the photo.'
            : undefined,
          recurringWarning:
            repeatEnabled && activeMethod !== 'itemized'
              ? 'Saved offline as a one-time expense. Add the recurring schedule once back online.'
              : undefined,
        });
        return true;
      }

      const rpcName =
        activeMethod === 'itemized'
          ? 'create_itemized_expense_with_records'
          : 'create_expense_with_records';
      const rpcArgs = {
        p_expense: { ...expenseInput, idempotency_key: idempotencyKey },
        p_payers: payerAmounts,
        p_shares: expenseShares,
        ...(activeMethod === 'itemized' ? { p_items: itemizedItems } : {}),
      };
      const { data: expenseId, error: expError } = await db.rpc(rpcName, rpcArgs);

      if (expError || typeof expenseId !== 'string' || !expenseId) {
        setError(
          toSafeErrorMessage(
            expError,
            'Expense was not confirmed as fully persisted. Please retry.'
          )
        );
        return false;
      }

      let receiptUploaded = false;
      let receiptWarning: string | undefined;
      if (receiptFile) {
        try {
          const compressed = await compressReceiptImage(receiptFile);
          const receiptPath = `${user.id}/${expenseId}.${compressed.extension}`;
          const storageClient = (
            supabase as unknown as {
              storage?: {
                from: (bucket: string) => {
                  upload: (
                    path: string,
                    blob: Blob,
                    options: { contentType: string }
                  ) => Promise<{ error: unknown }>;
                };
              };
            }
          ).storage;
          if (storageClient) {
            const { error: uploadError } = await storageClient
              .from('receipts')
              .upload(receiptPath, compressed.blob, { contentType: compressed.contentType });
            if (uploadError) {
              throw uploadError;
            }
            const { error: attachError } = await db.rpc('attach_expense_receipt', {
              p_expense_id: expenseId,
              p_receipt_path: receiptPath,
            });
            if (attachError) {
              throw attachError;
            }
            receiptUploaded = true;
          }
        } catch {
          receiptWarning = 'Expense saved, but receipt photo upload failed.';
        }
      }

      let recurringScheduled: { frequency: RecurringFrequency; nextRunDate: string } | undefined;
      let recurringWarning: string | undefined;
      if (repeatEnabled && activeMethod !== 'itemized') {
        try {
          const nextRunDate = computeNextRunDate(expenseDate, repeatFrequency);
          const { error: recurringErr } = await db.rpc('create_recurring_expense', {
            p_title: title.trim(),
            p_amount_paise: targetTotalPaise,
            p_frequency: repeatFrequency,
            p_next_run_date: nextRunDate,
            p_group_id: selectedGroupId,
            p_category: category || null,
            p_notes: notes || null,
            p_split_method: persistedSplitMethod,
            p_payers: payerAmounts,
            p_shares: expenseShares,
          });
          if (recurringErr) {
            throw recurringErr;
          }
          recurringScheduled = { frequency: repeatFrequency, nextRunDate };
        } catch {
          recurringWarning = 'Expense saved, but recurring schedule could not be created.';
        }
      }

      invalidateLedgerCaches(user.id);
      setSubmissionSuccess({
        id: expenseId,
        title: title.trim(),
        totalPaise: targetTotalPaise,
        userSharePaise: userShare,
        isPendingApproval: otherParticipants.length > 0,
        receiptUploaded,
        receiptWarning,
        recurringScheduled,
        recurringWarning,
      });
      return true;
    } catch (saveError) {
      setError(toSafeErrorMessage(saveError, 'Expense could not be saved. Please retry.'));
      return false;
    } finally {
      setSaving(false);
    }
  };

  const handleOpenConfirmation = (methodOverride?: SplitMethod) => {
    if (!user || contactsLoading || contactsError) return;
    const activeMethod = methodOverride ?? splitMethod;
    if (methodOverride) setSplitMethod(methodOverride);
    const targetTotalPaise =
      activeMethod === 'itemized'
        ? (itemizedComputation.result?.grandTotalPaise ?? 0)
        : baseTotalPaise;

    setError(null);
    if (!title.trim()) {
      setError('Please enter a title.');
      return;
    }
    if (targetTotalPaise <= 0 || targetTotalPaise > MAX_EXPENSE_PAISE) {
      setError('Please enter a valid amount.');
      return;
    }
    if (participants.length === 0) {
      setError('Select at least one participant.');
      return;
    }

    const currentAllocations = computeAllocationsFor(activeMethod, targetTotalPaise);
    if (!currentAllocations) {
      setError('Could not compute split. Check your inputs.');
      return;
    }

    const payerAmounts = validatePayersForTotal(targetTotalPaise);
    if (!payerAmounts) {
      setError('Payer contributions do not add up to the expense total.');
      return;
    }

    setShowConfirmModal(true);
  };

  const renderNetImpactPill = (impact: number | null) => {
    if (impact === null) return null;
    if (impact > 0) {
      return (
        <span className="badge-positive inline-flex items-center px-3 py-1 text-xs font-semibold tabular-nums">
          You lent {formatINR(impact)}
        </span>
      );
    }
    if (impact < 0) {
      return (
        <span className="badge-negative inline-flex items-center px-3 py-1 text-xs font-semibold tabular-nums">
          You owe {formatINR(Math.abs(impact))}
        </span>
      );
    }
    return (
      <span className="badge-neutral inline-flex items-center px-3 py-1 text-xs font-semibold tabular-nums">
        Settled (₹0.00)
      </span>
    );
  };

  const confirmModalPayers = validatePayersForTotal(effectiveTotalPaise) ?? [];
  const profileLookup = useMemo(() => {
    const map = new Map<string, Profile>();
    for (const p of availableProfiles) map.set(p.id, p);
    for (const p of participants) map.set(p.userId, p.profile);
    for (const p of payers) map.set(p.userId, p.profile);
    return map;
  }, [availableProfiles, participants, payers]);

  const renderConfirmModal = () =>
    showConfirmModal && (
      <SheetDialog title="Confirm expense submission" onClose={() => setShowConfirmModal(false)}>
        <div className="space-y-4 p-5">
          <h2 className="text-primary text-lg font-bold">Confirm expense</h2>
          <div className="space-y-2.5 rounded-xl border border-[rgb(var(--color-border))] bg-[rgb(var(--color-bg-secondary))] p-4">
            <div className="flex items-center justify-between">
              <span className="text-muted text-xs">Title</span>
              <span className="text-primary text-sm font-semibold">{title.trim()}</span>
            </div>
            <div className="flex items-center justify-between">
              <span className="text-muted text-xs">Total Amount</span>
              <span className="text-primary text-base font-bold tabular-nums">
                {formatINR(effectiveTotalPaise)}
              </span>
            </div>
            {splitMethod === 'itemized' && itemizedComputation.result && (
              <div className="border-app space-y-1 border-t pt-2 text-xs">
                <div className="flex justify-between">
                  <span className="text-muted">Items subtotal</span>
                  <span className="text-secondary tabular-nums">
                    {formatINR(itemizedComputation.result.itemSubtotalPaise)}
                  </span>
                </div>
                {itemizedComputation.result.discountPaise > 0 && (
                  <div className="flex justify-between">
                    <span className="text-muted">Discount</span>
                    <span className="text-[rgb(var(--color-positive))] tabular-nums">
                      -{formatINR(itemizedComputation.result.discountPaise)}
                    </span>
                  </div>
                )}
                {itemizedComputation.result.taxPaise > 0 && (
                  <div className="flex justify-between">
                    <span className="text-muted">Tax / GST</span>
                    <span className="text-secondary tabular-nums">
                      +{formatINR(itemizedComputation.result.taxPaise)}
                    </span>
                  </div>
                )}
                {itemizedComputation.result.tipPaise > 0 && (
                  <div className="flex justify-between">
                    <span className="text-muted">Tip / Service Charge</span>
                    <span className="text-secondary tabular-nums">
                      +{formatINR(itemizedComputation.result.tipPaise)}
                    </span>
                  </div>
                )}
              </div>
            )}
            <div className="border-app space-y-1 border-t pt-2">
              <span className="text-muted block text-xs">Paid by</span>
              {confirmModalPayers.map((payer) => (
                <div key={payer.userId} className="flex items-center justify-between text-xs">
                  <span className="text-primary font-medium">
                    {profileLookup.get(payer.userId)?.display_name ?? payer.userId}
                  </span>
                  <span className="text-secondary font-semibold tabular-nums">
                    {formatINR(payer.amountPaise)}
                  </span>
                </div>
              ))}
            </div>
            <div className="border-app flex items-center justify-between border-t pt-2">
              <span className="text-muted text-xs">Your Share</span>
              <span className="text-primary text-sm font-semibold tabular-nums">
                {formatINR(allocations?.find((a) => a.userId === user?.id)?.amountPaise ?? 0)}
              </span>
            </div>
            <div className="flex items-center justify-between">
              <span className="text-muted text-xs">Split Method</span>
              <span className="text-secondary text-xs font-medium uppercase">{splitMethod}</span>
            </div>
          </div>

          <p className="text-muted text-xs">
            {participants.some((p) => p.userId !== user?.id)
              ? 'This expense will be created in pending approval state. Other participants must review and approve their shares before it affects confirmed balances.'
              : 'You are the sole participant. This expense will be confirmed immediately.'}
          </p>

          {/* Receipt Photo Attachment */}
          <div className="rounded-xl border border-[rgb(var(--color-border))] bg-[rgb(var(--color-bg-secondary))] p-3">
            <div className="flex items-center justify-between gap-2">
              <label
                htmlFor="expense-confirm-receipt-input"
                className="text-primary flex cursor-pointer items-center gap-2 text-sm font-medium"
              >
                <Camera size={16} className="text-[rgb(var(--color-accent))]" />
                <span>Attach receipt</span>
              </label>
              <input
                id="expense-confirm-receipt-input"
                type="file"
                accept="image/jpeg,image/png,image/webp"
                onChange={handleReceiptFileChange}
                className="sr-only"
              />
              {receiptFile ? (
                <button
                  type="button"
                  onClick={() => {
                    setReceiptFile(null);
                    setReceiptError(null);
                  }}
                  className="text-muted text-xs hover:underline"
                >
                  Remove
                </button>
              ) : (
                <label
                  htmlFor="expense-confirm-receipt-input"
                  className="chip cursor-pointer text-xs font-medium"
                >
                  Choose image
                </label>
              )}
            </div>
            {receiptFile && (
              <div className="mt-2 flex items-center gap-2.5">
                {receiptPreviewUrl && (
                  <img
                    src={receiptPreviewUrl}
                    alt="Receipt preview"
                    className="h-10 w-10 rounded-lg border border-[rgb(var(--color-border))] object-cover"
                  />
                )}
                <div className="min-w-0 flex-1">
                  <p className="text-primary truncate text-xs font-medium">{receiptFile.name}</p>
                  <p className="text-muted text-[11px]">
                    {Math.max(1, Math.round(receiptFile.size / 1024))} KB · Compressed on save
                  </p>
                </div>
                <span className="badge-positive rounded-full px-2 py-0.5 text-[11px] font-medium">
                  Ready
                </span>
              </div>
            )}
            {receiptError && (
              <p className="mt-2 text-xs text-[rgb(var(--color-negative))]">{receiptError}</p>
            )}
          </div>

          {/* Recurring Expense Toggle */}
          <div className="rounded-xl border border-[rgb(var(--color-border))] bg-[rgb(var(--color-bg-secondary))] p-3">
            <label className="flex cursor-pointer items-center justify-between gap-2">
              <span className="text-primary flex items-center gap-2 text-sm font-medium">
                <Repeat size={16} className="text-[rgb(var(--color-accent))]" />
                Repeat bill
              </span>
              <input
                type="checkbox"
                checked={repeatEnabled}
                onChange={(e) => setRepeatEnabled(e.target.checked)}
                aria-label="Repeat bill"
              />
            </label>
            {repeatEnabled && (
              <div className="mt-3 space-y-2">
                <div className="grid grid-cols-4 gap-1.5">
                  {RECURRING_FREQUENCIES.map((freq) => (
                    <button
                      key={freq.value}
                      type="button"
                      onClick={() => setRepeatFrequency(freq.value)}
                      className={`rounded-lg px-2 py-1.5 text-xs font-medium transition-colors ${
                        repeatFrequency === freq.value
                          ? 'bg-[rgb(var(--color-accent))] text-white'
                          : 'bg-tertiary text-secondary'
                      }`}
                    >
                      {freq.label}
                    </button>
                  ))}
                </div>
                <p className="text-muted text-[11px]">
                  Next cycle: {computeNextRunDate(expenseDate, repeatFrequency)}
                </p>
              </div>
            )}
          </div>

          {error && <ErrorMessage message={error} />}

          <div className="flex gap-2 pt-2">
            <button
              type="button"
              onClick={() => setShowConfirmModal(false)}
              className="btn-secondary flex-1"
              disabled={saving}
            >
              Cancel
            </button>
            <button
              type="button"
              onClick={async () => {
                const saved = await handleSave();
                if (saved) setShowConfirmModal(false);
              }}
              className="btn-primary inline-flex flex-1 items-center justify-center gap-2"
              disabled={saving}
            >
              {saving ? <Spinner size={16} /> : null}
              Confirm & Submit
            </button>
          </div>
        </div>
      </SheetDialog>
    );

  if (submissionSuccess) {
    return (
      <div className="bg-app flex min-h-[100dvh] flex-col">
        <PageHeader title="Expense submitted" />
        <div className="mx-auto flex w-full max-w-md flex-1 flex-col justify-center p-6 text-center">
          <div className="mx-auto mb-4 flex h-14 w-14 items-center justify-center rounded-full bg-[rgb(var(--color-accent)/0.12)] text-[rgb(var(--color-accent))]">
            <CheckCircle2 size={32} />
          </div>
          <h2 className="text-primary text-xl font-bold">
            {submissionSuccess.isOfflineQueued ? 'Saved offline' : 'Expense submitted'}
          </h2>
          <p className="text-secondary mt-2 text-base font-semibold">
            {submissionSuccess.title} — {formatINR(submissionSuccess.totalPaise)}
          </p>
          <p className="text-muted mt-1 text-sm">
            Your share — {formatINR(submissionSuccess.userSharePaise)}
          </p>
          <div className="mt-4 inline-flex items-center justify-center gap-1.5 self-center rounded-full bg-[rgb(var(--color-pending)/0.15)] px-3 py-1 text-xs font-medium text-[rgb(var(--color-pending))]">
            Status —{' '}
            {submissionSuccess.isOfflineQueued
              ? 'Queued on Device'
              : submissionSuccess.isPendingApproval
                ? 'Pending Approval'
                : 'Confirmed'}
          </div>
          <p className="text-secondary mt-3 text-sm">
            {submissionSuccess.isOfflineQueued
              ? 'Stored safely on your device and will sync automatically when you reconnect.'
              : submissionSuccess.isPendingApproval
                ? 'Waiting for the other required participants to approve.'
                : 'All required participants have approved this expense.'}
          </p>
          {submissionSuccess.receiptUploaded && (
            <p className="mt-2 text-xs text-[rgb(var(--color-positive))]">
              ✓ Receipt photo attached
            </p>
          )}
          {submissionSuccess.receiptWarning && (
            <p className="mt-2 text-xs text-[rgb(var(--color-pending))]">
              {submissionSuccess.receiptWarning}
            </p>
          )}
          {submissionSuccess.recurringScheduled && (
            <p className="mt-2 text-xs text-[rgb(var(--color-positive))]">
              ✓ Repeats {submissionSuccess.recurringScheduled.frequency} (next:{' '}
              {submissionSuccess.recurringScheduled.nextRunDate})
            </p>
          )}
          {submissionSuccess.recurringWarning && (
            <p className="mt-2 text-xs text-[rgb(var(--color-pending))]">
              {submissionSuccess.recurringWarning}
            </p>
          )}
          <div className="mt-6 flex flex-col gap-2.5 sm:flex-row sm:justify-center">
            {!submissionSuccess.isOfflineQueued && (
              <button
                type="button"
                onClick={() => navigate(`/expenses/${submissionSuccess.id}`, { replace: true })}
                className="btn-primary w-full px-6 py-2.5 text-sm font-medium sm:w-auto"
              >
                View Expense
              </button>
            )}
            <button
              type="button"
              onClick={() => navigate('/', { replace: true })}
              className={`${submissionSuccess.isOfflineQueued ? 'btn-primary' : 'btn-secondary'} w-full px-6 py-2.5 text-sm font-medium sm:w-auto`}
            >
              Done
            </button>
          </div>
        </div>
      </div>
    );
  }

  if (step === 'basic') {
    const step1RemainingPayerPaise = baseTotalPaise - payerAllocatedSumPaise;
    return (
      <div className="bg-app min-h-[100dvh]">
        <PageHeader title="Add expense" back />
        <div className="page-content space-y-5 pt-4">
          {contactsError && (
            <ErrorMessage message={contactsError} retry={() => void loadContacts()} />
          )}
          {usingOfflineCache && (
            <div
              role="status"
              className="flex items-center gap-2 rounded-lg border border-[rgb(var(--color-border))] bg-[rgb(var(--color-bg-secondary))] px-3 py-2 text-xs text-[rgb(var(--color-text-secondary))]"
            >
              <WifiOff size={14} className="shrink-0" />
              <span>
                Offline mode — showing cached contacts. Expense will queue safely on device.
              </span>
            </div>
          )}
          {queueWarning && (
            <div
              role="status"
              className="rounded-lg border border-[rgb(var(--color-pending)/0.35)] bg-[rgb(var(--color-pending)/0.08)] p-3 text-xs text-[rgb(var(--color-pending))]"
            >
              {queueWarning}
            </div>
          )}

          <div>
            <div className="mb-1 flex items-center justify-between">
              <label htmlFor="expense-amount" className="text-muted block text-xs">
                Amount (supports +, -, *, /, %)
              </label>
              {renderNetImpactPill(netImpactPaise)}
            </div>
            <AmountExpressionInput
              id="expense-amount"
              value={amountStr}
              onChange={setAmountStr}
              className="h-14 text-2xl font-bold"
              placeholder="0.00"
            />
            <div className="mt-2 flex flex-wrap gap-2">
              {QUICK_AMOUNTS.map((amt) => (
                <button
                  key={amt}
                  type="button"
                  onClick={() => handleQuickAddAmount(amt)}
                  className="chip hover:border-[rgb(var(--color-accent))] active:scale-95"
                >
                  +₹{amt}
                </button>
              ))}
            </div>
          </div>

          <div>
            <label htmlFor="expense-title" className="text-muted mb-1 block text-xs">
              What's it for?
            </label>
            <input
              id="expense-title"
              type="text"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              className="input"
              placeholder="Dinner, taxi, groceries…"
              maxLength={120}
            />
            <div className="mt-2 flex flex-wrap gap-1.5">
              {QUICK_TITLES.map((qt) => (
                <button
                  key={qt.label}
                  type="button"
                  onClick={() => handleQuickTitle(qt)}
                  className={`chip transition-colors ${
                    title === qt.label
                      ? 'border-[rgb(var(--color-accent))] bg-[rgb(var(--color-accent)/0.12)] text-[rgb(var(--color-accent))]'
                      : ''
                  }`}
                >
                  {qt.label}
                </button>
              ))}
            </div>
          </div>

          {!groupIdParam && availableGroups.length > 0 && (
            <div>
              <label htmlFor="expense-group" className="text-muted mb-1 block text-xs">
                Group (optional)
              </label>
              <select
                id="expense-group"
                value={selectedGroupId ?? ''}
                onChange={(e) => setSelectedGroupId(e.target.value || null)}
                className="input"
              >
                <option value="">Personal / Friends</option>
                {availableGroups.map((g) => (
                  <option key={g.id} value={g.id}>
                    {g.name}
                  </option>
                ))}
              </select>
            </div>
          )}

          <button
            type="button"
            onClick={() => setShowAdvanced(!showAdvanced)}
            className="text-muted flex items-center gap-2 text-sm"
          >
            <ChevronDown
              size={16}
              className={`transition-transform ${showAdvanced ? 'rotate-180' : ''}`}
            />
            {showAdvanced ? 'Less options' : 'Date, category, notes'}
          </button>

          {showAdvanced && (
            <div className="space-y-4">
              <div>
                <label className="text-muted mb-1 block text-xs">
                  <Calendar size={12} className="mr-1 inline" />
                  Date
                </label>
                <input
                  type="date"
                  value={expenseDate}
                  onChange={(e) => setExpenseDate(e.target.value)}
                  className="input"
                />
              </div>
              <div>
                <label className="text-muted mb-1 block text-xs">
                  <Tag size={12} className="mr-1 inline" />
                  Category
                </label>
                <select
                  value={category}
                  onChange={(e) => {
                    setCategory(e.target.value);
                    setAutoCategoryFromQuickTitle(false);
                  }}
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
                <label className="text-muted mb-1 block text-xs">
                  <StickyNote size={12} className="mr-1 inline" />
                  Notes
                </label>
                <textarea
                  value={notes}
                  onChange={(e) => setNotes(e.target.value)}
                  className="input"
                  rows={2}
                  placeholder="Optional"
                  maxLength={500}
                />
              </div>
            </div>
          )}

          <div>
            <div className="mb-2 flex items-center justify-between">
              <label className="text-muted text-xs">
                <Users size={12} className="mr-1 inline" />
                Participants ({participants.length})
              </label>
              {availableProfiles.length > 1 && (
                <div className="flex items-center gap-2">
                  {participants.length < availableProfiles.length && (
                    <button
                      type="button"
                      onClick={() =>
                        setParticipants(
                          availableProfiles.map((p) => ({ userId: p.id, profile: p }))
                        )
                      }
                      className="text-xs font-medium text-[rgb(var(--color-accent))]"
                    >
                      Select all
                    </button>
                  )}
                  {participants.length > 0 && (
                    <button
                      type="button"
                      onClick={() => {
                        setParticipants([]);
                        setLineItems((prev) => prev.map((item) => ({ ...item, participants: [] })));
                      }}
                      className="text-muted text-xs font-medium"
                    >
                      Clear
                    </button>
                  )}
                </div>
              )}
            </div>

            {availableProfiles.length > 6 && (
              <div className="relative mb-2">
                <Search
                  size={14}
                  className="text-muted pointer-events-none absolute top-1/2 left-3 -translate-y-1/2"
                />
                <input
                  type="text"
                  value={participantQuery}
                  onChange={(e) => setParticipantQuery(e.target.value)}
                  className="input pl-8 text-sm"
                  placeholder="Filter friends…"
                  aria-label="Filter participants"
                />
              </div>
            )}

            <div className="flex flex-wrap gap-2">
              {filteredProfiles.map((p) => {
                const selected = participantMap.has(p.id);
                return (
                  <button
                    key={p.id}
                    type="button"
                    onClick={() => toggleParticipant(p)}
                    className={`flex items-center gap-1.5 rounded-full px-3 py-1.5 text-sm transition-colors ${selected ? 'bg-[rgb(var(--color-accent))] text-white' : 'bg-tertiary text-secondary'}`}
                  >
                    <Avatar src={p.avatar_url} name={p.display_name} size={20} />
                    {p.display_name}
                  </button>
                );
              })}
            </div>
          </div>

          <div>
            <label className="text-muted mb-2 block text-xs">Paid by</label>
            <div className="flex flex-wrap gap-2">
              {availableProfiles.map((p) => {
                const selected = payers.some((x) => x.userId === p.id);
                return (
                  <button
                    key={p.id}
                    type="button"
                    onClick={() => togglePayer(p)}
                    className={`flex items-center gap-1.5 rounded-full px-3 py-1.5 text-sm transition-colors ${selected ? 'bg-[rgb(var(--color-positive)/0.9)] text-white' : 'bg-tertiary text-secondary'}`}
                  >
                    <Avatar src={p.avatar_url} name={p.display_name} size={20} />
                    {p.display_name}
                  </button>
                );
              })}
            </div>
            {payers.length > 1 && (
              <div className="mt-3 space-y-2 rounded-xl border border-[rgb(var(--color-border))] bg-[rgb(var(--color-bg-secondary))] p-3">
                <div className="flex items-center justify-between gap-2">
                  <p
                    className={`text-xs font-medium tabular-nums ${
                      step1RemainingPayerPaise === 0 && baseTotalPaise > 0
                        ? 'text-[rgb(var(--color-positive))]'
                        : 'text-[rgb(var(--color-negative))]'
                    }`}
                  >
                    {step1RemainingPayerPaise === 0 && baseTotalPaise > 0
                      ? `✓ Payers match total (${formatINR(baseTotalPaise)})`
                      : step1RemainingPayerPaise > 0
                        ? `Remaining to allocate: ${formatINR(step1RemainingPayerPaise)}`
                        : `Over-allocated by ${formatINR(Math.abs(step1RemainingPayerPaise))}`}
                  </p>
                  <button
                    type="button"
                    onClick={() => splitPayersEvenly(baseTotalPaise)}
                    disabled={baseTotalPaise <= 0}
                    className="chip text-xs font-semibold text-[rgb(var(--color-accent))] disabled:opacity-40"
                  >
                    Split evenly
                  </button>
                </div>
                {payers.map((payer) => (
                  <div key={payer.userId} className="flex items-center gap-2">
                    <Avatar
                      src={payer.profile.avatar_url}
                      name={payer.profile.display_name}
                      size={28}
                    />
                    <span className="text-primary flex-1 text-sm">
                      {payer.profile.display_name}
                    </span>
                    <AmountExpressionInput
                      compact
                      wrapperClassName="w-32"
                      className="text-sm"
                      value={payer.amountStr}
                      onChange={(val) =>
                        setPayers((prev) =>
                          prev.map((p) =>
                            p.userId === payer.userId ? { ...p, amountStr: val } : p
                          )
                        )
                      }
                      aria-label={`Paid by ${payer.profile.display_name}`}
                      placeholder="0.00"
                    />
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* Receipt Photo Attachment */}
          <div className="rounded-xl border border-[rgb(var(--color-border))] bg-[rgb(var(--color-bg-secondary))] p-3">
            <div className="flex items-center justify-between gap-2">
              <label
                htmlFor="expense-receipt-input"
                className="text-primary flex cursor-pointer items-center gap-2 text-sm font-medium"
              >
                <Camera size={16} className="text-[rgb(var(--color-accent))]" />
                <span>Attach receipt</span>
              </label>
              <input
                id="expense-receipt-input"
                type="file"
                accept="image/jpeg,image/png,image/webp"
                onChange={handleReceiptFileChange}
                className="sr-only"
              />
              {receiptFile ? (
                <button
                  type="button"
                  onClick={() => {
                    setReceiptFile(null);
                    setReceiptError(null);
                  }}
                  className="text-muted text-xs hover:underline"
                >
                  Remove
                </button>
              ) : (
                <label
                  htmlFor="expense-receipt-input"
                  className="chip cursor-pointer text-xs font-medium"
                >
                  Choose image
                </label>
              )}
            </div>
            {receiptFile && (
              <div className="mt-2 flex items-center gap-2.5">
                {receiptPreviewUrl && (
                  <img
                    src={receiptPreviewUrl}
                    alt="Receipt preview"
                    className="h-10 w-10 rounded-lg border border-[rgb(var(--color-border))] object-cover"
                  />
                )}
                <div className="min-w-0 flex-1">
                  <p className="text-primary truncate text-xs font-medium">{receiptFile.name}</p>
                  <p className="text-muted text-[11px]">
                    {Math.max(1, Math.round(receiptFile.size / 1024))} KB · Compressed on save
                  </p>
                </div>
                <span className="badge-positive rounded-full px-2 py-0.5 text-[11px] font-medium">
                  Ready
                </span>
              </div>
            )}
            {receiptError && (
              <p className="mt-2 text-xs text-[rgb(var(--color-negative))]">{receiptError}</p>
            )}
          </div>

          {/* Recurring Expense Toggle */}
          <div className="rounded-xl border border-[rgb(var(--color-border))] bg-[rgb(var(--color-bg-secondary))] p-3">
            <label className="flex cursor-pointer items-center justify-between gap-2">
              <span className="text-primary flex items-center gap-2 text-sm font-medium">
                <Repeat size={16} className="text-[rgb(var(--color-accent))]" />
                Repeat bill
              </span>
              <input
                type="checkbox"
                checked={repeatEnabled}
                onChange={(e) => setRepeatEnabled(e.target.checked)}
                aria-label="Repeat bill"
              />
            </label>
            {repeatEnabled && (
              <div className="mt-3 space-y-2">
                <div className="grid grid-cols-4 gap-1.5">
                  {RECURRING_FREQUENCIES.map((freq) => (
                    <button
                      key={freq.value}
                      type="button"
                      onClick={() => setRepeatFrequency(freq.value)}
                      className={`rounded-lg px-2 py-1.5 text-xs font-medium transition-colors ${
                        repeatFrequency === freq.value
                          ? 'bg-[rgb(var(--color-accent))] text-white'
                          : 'bg-tertiary text-secondary'
                      }`}
                    >
                      {freq.label}
                    </button>
                  ))}
                </div>
                <p className="text-muted text-[11px]">
                  Next cycle: {computeNextRunDate(expenseDate, repeatFrequency)}
                </p>
              </div>
            )}
          </div>

          {error && <ErrorMessage message={error} />}

          <div className="flex flex-col gap-2 sm:flex-row">
            <button
              type="button"
              onClick={() => {
                if (contactsLoading || contactsError) return;
                if (!title.trim() || baseTotalPaise <= 0 || baseTotalPaise > MAX_EXPENSE_PAISE) {
                  setError('Enter an amount and description.');
                  return;
                }
                if (participants.length === 0) {
                  setError('Select at least one participant.');
                  return;
                }
                if (payers.length === 0) {
                  setError('Select at least one payer.');
                  return;
                }
                if (!validatePayersForTotal(baseTotalPaise)) {
                  setError('Payer contributions do not add up to the expense total.');
                  return;
                }
                setError(null);
                handleOpenConfirmation('equal');
              }}
              className="btn-primary flex-1"
              disabled={contactsLoading || !!contactsError || saving}
            >
              <Sparkles size={16} />
              Save Equal Split
            </button>
            <button
              type="button"
              onClick={() => {
                if (contactsLoading || contactsError) return;
                if (!title.trim() || baseTotalPaise <= 0 || baseTotalPaise > MAX_EXPENSE_PAISE) {
                  setError('Enter an amount and description.');
                  return;
                }
                if (participants.length === 0) {
                  setError('Select at least one participant.');
                  return;
                }
                if (payers.length === 0) {
                  setError('Select at least one payer.');
                  return;
                }
                if (!validatePayersForTotal(baseTotalPaise)) {
                  setError('Payer contributions do not add up to the expense total.');
                  return;
                }
                setError(null);
                setStep('split');
              }}
              className="btn-secondary flex-1"
              disabled={contactsLoading || !!contactsError}
            >
              Next: Split
            </button>
          </div>
        </div>
        {renderConfirmModal()}
      </div>
    );
  }

  const allocationSum = allocations?.reduce((a, b) => a + b.amountPaise, 0) ?? 0;
  const payerMatchesEffective = Boolean(validatePayersForTotal(effectiveTotalPaise));
  const reconciled =
    allocations !== null &&
    effectiveTotalPaise > 0 &&
    allocationSum === effectiveTotalPaise &&
    payerMatchesEffective;
  const unequalCurrentSum = participants.reduce((sum, p) => sum + (p.amountPaise ?? 0), 0);
  const pctCurrentSum = participants.reduce(
    (sum, p) => sum + (Number.isFinite(p.percentage) ? (p.percentage ?? 0) : 0),
    0
  );

  return (
    <div className="bg-app min-h-[100dvh]">
      <PageHeader title="Split method" back={() => setStep('basic')} />
      <div className="page-content space-y-4 pt-4">
        {contactsError && (
          <ErrorMessage message={contactsError} retry={() => void loadContacts()} />
        )}
        <div className="card space-y-2 text-center">
          <p className="text-primary text-2xl font-bold tabular-nums">
            {formatINR(effectiveTotalPaise)}
          </p>
          <p className="text-muted text-sm">{title}</p>
          <div className="flex justify-center">{renderNetImpactPill(netImpactPaise)}</div>
          {splitMethod === 'itemized' &&
            payers.length > 1 &&
            !payerMatchesEffective &&
            effectiveTotalPaise > 0 && (
              <div className="mt-2 flex flex-wrap items-center justify-center gap-2 text-xs text-[rgb(var(--color-pending))]">
                <span>Payer shares need updating to match {formatINR(effectiveTotalPaise)}.</span>
                <button
                  type="button"
                  onClick={() => splitPayersEvenly(effectiveTotalPaise)}
                  className="chip font-semibold text-[rgb(var(--color-accent))]"
                >
                  Split payers evenly
                </button>
              </div>
            )}
        </div>

        <div className="grid grid-cols-3 gap-2 sm:grid-cols-6">
          {SPLIT_METHODS.map((m) => (
            <button
              key={m.value}
              type="button"
              onClick={() => setSplitMethod(m.value)}
              className={`rounded-lg px-3 py-2 text-sm font-medium transition-colors ${splitMethod === m.value ? 'bg-[rgb(var(--color-accent))] text-white' : 'bg-tertiary text-secondary'}`}
            >
              {m.label}
            </button>
          ))}
        </div>

        {splitMethod === 'unequal' && (
          <div className="space-y-2">
            {participants.map((p) => (
              <div key={p.userId} className="flex items-center gap-2">
                <Avatar src={p.profile.avatar_url} name={p.profile.display_name} size={28} />
                <span className="text-primary flex-1 text-sm">{p.profile.display_name}</span>
                <AmountExpressionInput
                  compact
                  wrapperClassName="w-32"
                  className="text-sm"
                  value={
                    p.amountStr ??
                    (p.amountPaise !== undefined && p.amountPaise > 0
                      ? (p.amountPaise / 100).toString()
                      : '')
                  }
                  onChange={(raw) => {
                    const paise = evaluateAmountExpression(raw).paise ?? 0;
                    setParticipants((prev) =>
                      prev.map((x) =>
                        x.userId === p.userId ? { ...x, amountStr: raw, amountPaise: paise } : x
                      )
                    );
                  }}
                  aria-label={`Amount for ${p.profile.display_name}`}
                  placeholder="0.00"
                />
              </div>
            ))}
            <div className="flex items-center justify-between pt-1">
              {effectiveTotalPaise - unequalCurrentSum > 0 ? (
                <button
                  type="button"
                  onClick={handleAutoFillUnequal}
                  className="chip text-xs font-semibold text-[rgb(var(--color-accent))]"
                >
                  Auto-fill remaining ({formatINR(effectiveTotalPaise - unequalCurrentSum)})
                </button>
              ) : (
                <span />
              )}
              <p
                className={`text-right text-xs tabular-nums ${unequalCurrentSum === effectiveTotalPaise ? 'text-[rgb(var(--color-positive))]' : 'text-[rgb(var(--color-negative))]'}`}
              >
                {formatINR(unequalCurrentSum)} of {formatINR(effectiveTotalPaise)}
              </p>
            </div>
          </div>
        )}

        {splitMethod === 'percentage' && (
          <div className="space-y-2">
            {participants.map((p) => (
              <div key={p.userId} className="flex items-center gap-2">
                <Avatar src={p.profile.avatar_url} name={p.profile.display_name} size={28} />
                <span className="text-primary flex-1 text-sm">{p.profile.display_name}</span>
                <div className="relative w-24">
                  <input
                    type="number"
                    inputMode="decimal"
                    value={
                      p.percentage !== undefined && Number.isFinite(p.percentage)
                        ? p.percentage
                        : ''
                    }
                    onChange={(e) => {
                      const parsed = e.target.value === '' ? undefined : parseFloat(e.target.value);
                      setParticipants((prev) =>
                        prev.map((x) =>
                          x.userId === p.userId
                            ? {
                                ...x,
                                percentage:
                                  parsed !== undefined && Number.isFinite(parsed)
                                    ? parsed
                                    : undefined,
                              }
                            : x
                        )
                      );
                    }}
                    className="input pr-6 text-sm"
                    placeholder="0"
                    max="100"
                    min="0"
                  />
                  <span className="text-muted absolute top-1/2 right-2 -translate-y-1/2 text-sm">
                    %
                  </span>
                </div>
              </div>
            ))}
            <div className="flex items-center justify-between pt-1">
              {100 - pctCurrentSum > 0.001 ? (
                <button
                  type="button"
                  onClick={handleAutoFillPercentage}
                  className="chip text-xs font-semibold text-[rgb(var(--color-accent))]"
                >
                  Auto-fill remaining ({(100 - pctCurrentSum).toFixed(1)}%)
                </button>
              ) : (
                <span />
              )}
              <p
                className={`text-right text-xs tabular-nums ${Math.abs(pctCurrentSum - 100) < 0.01 ? 'text-[rgb(var(--color-positive))]' : 'text-[rgb(var(--color-negative))]'}`}
              >
                {pctCurrentSum.toFixed(1)}% of 100%
              </p>
            </div>
          </div>
        )}

        {splitMethod === 'shares' && (
          <div className="space-y-2">
            {participants.map((p) => (
              <div key={p.userId} className="flex items-center gap-2">
                <Avatar src={p.profile.avatar_url} name={p.profile.display_name} size={28} />
                <span className="text-primary flex-1 text-sm">{p.profile.display_name}</span>
                <div className="flex items-center gap-1">
                  <button
                    type="button"
                    onClick={() =>
                      setParticipants((prev) =>
                        prev.map((x) =>
                          x.userId === p.userId
                            ? { ...x, shares: Math.max(0.5, (x.shares ?? 1) - 0.5) }
                            : x
                        )
                      )
                    }
                    className="bg-tertiary text-secondary flex h-8 w-8 items-center justify-center rounded-full"
                    aria-label={`Decrease shares for ${p.profile.display_name}`}
                  >
                    <Minus size={14} />
                  </button>
                  <span className="text-primary w-8 text-center text-sm font-semibold tabular-nums">
                    {p.shares ?? 1}
                  </span>
                  <button
                    type="button"
                    onClick={() =>
                      setParticipants((prev) =>
                        prev.map((x) =>
                          x.userId === p.userId ? { ...x, shares: (x.shares ?? 1) + 0.5 } : x
                        )
                      )
                    }
                    className="bg-tertiary text-secondary flex h-8 w-8 items-center justify-center rounded-full"
                    aria-label={`Increase shares for ${p.profile.display_name}`}
                  >
                    <Plus size={14} />
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}

        {splitMethod === 'adjustment' && (
          <div className="space-y-2">
            <p className="text-muted text-xs">
              Equal split baseline with extra (+₹) or discount (-₹) per person.
            </p>
            {participants.map((p) => {
              const previewAmount = allocations?.find((a) => a.userId === p.userId)?.amountPaise;
              const currentRaw = p.adjustmentStr ?? '';
              const isNegative = currentRaw.trim().startsWith('-');
              return (
                <div key={p.userId} className="flex items-center gap-2">
                  <Avatar src={p.profile.avatar_url} name={p.profile.display_name} size={28} />
                  <div className="min-w-0 flex-1">
                    <p className="text-primary truncate text-sm">{p.profile.display_name}</p>
                    {previewAmount !== undefined && (
                      <p className="text-muted text-xs tabular-nums">
                        Share: {formatINR(previewAmount)}
                      </p>
                    )}
                  </div>
                  <div className="flex items-center gap-1">
                    <button
                      type="button"
                      aria-label={`Toggle sign for ${p.profile.display_name}`}
                      onClick={() => {
                        const stripped = currentRaw.trim().replace(/^[+-]\s*/, '');
                        const nextStr = stripped
                          ? `${isNegative ? '+' : '-'}${stripped}`
                          : isNegative
                            ? ''
                            : '-';
                        const parsed = parseSignedAdjustmentPaise(nextStr);
                        setParticipants((prev) =>
                          prev.map((x) =>
                            x.userId === p.userId
                              ? {
                                  ...x,
                                  adjustmentStr: nextStr,
                                  adjustmentPaise: parsed === null ? Number.NaN : parsed,
                                }
                              : x
                          )
                        );
                      }}
                      className="bg-tertiary text-secondary h-9 w-8 rounded-lg text-xs font-bold"
                    >
                      {isNegative ? '-' : '+'}
                    </button>
                    <input
                      type="text"
                      inputMode="text"
                      aria-label={`Adjustment for ${p.profile.display_name}`}
                      value={currentRaw}
                      onChange={(e) => {
                        const raw = e.target.value;
                        const parsed = parseSignedAdjustmentPaise(raw);
                        setParticipants((prev) =>
                          prev.map((x) =>
                            x.userId === p.userId
                              ? {
                                  ...x,
                                  adjustmentStr: raw,
                                  adjustmentPaise: parsed === null ? Number.NaN : parsed,
                                }
                              : x
                          )
                        );
                      }}
                      className="input w-28 text-sm"
                      placeholder="+0 / -0"
                    />
                  </div>
                </div>
              );
            })}
            {adjustmentValidationError && (
              <p className="text-xs text-[rgb(var(--color-negative))]">
                {adjustmentValidationError}
              </p>
            )}
          </div>
        )}

        {splitMethod === 'itemized' && (
          <div className="space-y-3">
            {/* Collapsible Smart Receipt Text Paste */}
            <div className="rounded-xl border border-[rgb(var(--color-border))] bg-[rgb(var(--color-bg-secondary))] p-3">
              <button
                type="button"
                onClick={() => setShowReceiptPaste((v) => !v)}
                className="text-primary flex w-full items-center justify-between text-xs font-semibold"
              >
                <span className="flex items-center gap-1.5">
                  <FileText size={14} className="text-[rgb(var(--color-accent))]" />
                  Paste bill text
                </span>
                <ChevronDown
                  size={14}
                  className={`transition-transform ${showReceiptPaste ? 'rotate-180' : ''}`}
                />
              </button>
              {receiptParseFeedback && (
                <p className="mt-1.5 text-xs text-[rgb(var(--color-positive))]">
                  {receiptParseFeedback}
                </p>
              )}
              {showReceiptPaste && (
                <div className="mt-2.5 space-y-2">
                  <textarea
                    aria-label="Paste bill text"
                    value={receiptPasteText}
                    onChange={(e) => setReceiptPasteText(e.target.value)}
                    rows={4}
                    className="input text-xs"
                    placeholder={'2x Paneer Tikka 480\nNaan 120\nDiscount 50\nGST 5%\nTip 40'}
                  />
                  <div className="flex justify-end gap-2">
                    <button
                      type="button"
                      onClick={() => {
                        setReceiptPasteText('');
                        setReceiptParseFeedback(null);
                      }}
                      className="btn-secondary px-3 py-1.5 text-xs"
                    >
                      Clear
                    </button>
                    <button
                      type="button"
                      onClick={handleParseReceiptPaste}
                      disabled={!receiptPasteText.trim()}
                      className="btn-primary px-3 py-1.5 text-xs"
                    >
                      Parse bill
                    </button>
                  </div>
                </div>
              )}
            </div>
            {lineItems.map((item, idx) => {
              const unitPaise = evaluateAmountExpression(item.unitPriceStr).paise ?? 0;
              const itemTotalPaise = computeLineItemTotalPaise(unitPaise, item.quantity);
              const itemAssignedSum = item.participants.reduce((s, p) => s + p.amountPaise, 0);
              return (
                <div key={item.id} className="card space-y-2">
                  <div className="flex items-center gap-2">
                    <input
                      type="text"
                      value={item.name}
                      onChange={(e) => updateLineItem(item.id, { name: e.target.value })}
                      className="input flex-1 text-sm"
                      placeholder={`Item ${idx + 1}`}
                    />
                    <button
                      type="button"
                      onClick={() =>
                        lineItems.length > 1 &&
                        setLineItems((prev) => prev.filter((x) => x.id !== item.id))
                      }
                      disabled={lineItems.length <= 1}
                      className="text-muted disabled:opacity-30"
                      aria-label={`Remove item ${idx + 1}`}
                    >
                      <X size={16} />
                    </button>
                  </div>
                  <div className="grid grid-cols-2 gap-2">
                    <div>
                      <p className="text-muted mb-1 text-xs">Unit price (₹)</p>
                      <AmountExpressionInput
                        compact
                        className="text-sm"
                        value={item.unitPriceStr}
                        onChange={(val) => updateLineItem(item.id, { unitPriceStr: val })}
                        aria-label={`Unit price for ${item.name || `item ${idx + 1}`}`}
                        placeholder="0.00"
                      />
                    </div>
                    <div>
                      <p className="text-muted mb-1 text-xs">Qty</p>
                      <input
                        type="number"
                        inputMode="decimal"
                        value={item.quantityStr ?? String(item.quantity)}
                        onChange={(e) => {
                          const raw = e.target.value;
                          const parsed = parseFloat(raw);
                          updateLineItem(item.id, {
                            quantityStr: raw,
                            quantity: Number.isFinite(parsed) && parsed > 0 ? parsed : 0,
                          });
                        }}
                        className="input text-sm"
                        min="0.01"
                        step="any"
                      />
                    </div>
                  </div>
                  <div>
                    <div className="mb-1 flex items-center justify-between">
                      <p className="text-muted text-xs">Split this item with</p>
                      {participants.length > 1 && (
                        <div className="flex gap-2">
                          <button
                            type="button"
                            onClick={() => setLineItemAllParticipants(item.id, true)}
                            className="text-xs font-medium text-[rgb(var(--color-accent))]"
                          >
                            All
                          </button>
                          {item.participants.length > 0 && (
                            <button
                              type="button"
                              onClick={() => setLineItemAllParticipants(item.id, false)}
                              className="text-muted text-xs"
                            >
                              Clear
                            </button>
                          )}
                        </div>
                      )}
                    </div>
                    <div className="space-y-1">
                      {participants.map((participant) => {
                        const allocation = item.participants.find(
                          (entry) => entry.userId === participant.userId
                        );
                        return (
                          <div key={participant.userId} className="flex items-center gap-2">
                            <label className="text-primary flex flex-1 items-center gap-2 text-sm">
                              <input
                                type="checkbox"
                                checked={Boolean(allocation)}
                                onChange={() =>
                                  toggleLineItemParticipant(item.id, participant.userId)
                                }
                              />
                              {participant.profile.display_name}
                            </label>
                            {allocation && (
                              <input
                                type="number"
                                inputMode="decimal"
                                min="0"
                                step="0.01"
                                aria-label={`${participant.profile.display_name} share for ${item.name || `item ${idx + 1}`}`}
                                value={
                                  allocation.amountStr ??
                                  (allocation.amountPaise > 0
                                    ? (allocation.amountPaise / 100).toString()
                                    : '')
                                }
                                onChange={(event) => {
                                  const raw = event.target.value;
                                  updateLineItemAllocation(
                                    item.id,
                                    participant.userId,
                                    evaluateAmountExpression(raw).paise ?? 0,
                                    raw
                                  );
                                }}
                                className="input w-28 text-sm"
                                placeholder="0.00"
                              />
                            )}
                          </div>
                        );
                      })}
                    </div>
                    <p
                      className={`mt-1 text-right text-xs tabular-nums ${
                        itemTotalPaise > 0 && itemAssignedSum === itemTotalPaise
                          ? 'text-[rgb(var(--color-positive))]'
                          : 'text-muted'
                      }`}
                    >
                      {formatINR(itemAssignedSum)} / {formatINR(itemTotalPaise)}
                    </p>
                  </div>
                </div>
              );
            })}

            <button
              type="button"
              onClick={() =>
                setLineItems((prev) => [
                  ...prev,
                  {
                    id: crypto.randomUUID(),
                    name: '',
                    quantity: 1,
                    unitPriceStr: '',
                    participants: [],
                  },
                ])
              }
              className="btn-secondary w-full text-sm"
            >
              <Plus size={14} /> Add item
            </button>

            {/* Discount, Tax / GST, Tip / Service Charge */}
            <div className="card space-y-3">
              <p className="section-title">Discount, Tax & Tip</p>

              <div>
                <label htmlFor="itemized-discount" className="text-muted mb-1 block text-xs">
                  Discount (₹)
                </label>
                <AmountExpressionInput
                  id="itemized-discount"
                  compact
                  className="text-sm"
                  value={discountStr}
                  onChange={setDiscountStr}
                  placeholder="0.00"
                />
              </div>

              <div>
                <div className="mb-1 flex items-center justify-between">
                  <label htmlFor="itemized-tax" className="text-muted text-xs">
                    Tax / GST ({taxMode === 'percent' ? '%' : '₹'})
                  </label>
                  <div className="flex items-center gap-1">
                    {taxMode === 'percent' &&
                      QUICK_GST_PERCENTS.map((pct) => (
                        <button
                          key={pct}
                          type="button"
                          onClick={() => setTaxStr(String(pct))}
                          className={`chip px-2 py-0.5 text-[11px] ${
                            taxStr === String(pct)
                              ? 'border-[rgb(var(--color-accent))] text-[rgb(var(--color-accent))]'
                              : ''
                          }`}
                        >
                          {pct}%
                        </button>
                      ))}
                    <button
                      type="button"
                      onClick={() => {
                        setTaxMode((m) => (m === 'percent' ? 'paise' : 'percent'));
                        setTaxStr('');
                      }}
                      className="chip px-2 py-0.5 text-[11px] font-semibold"
                    >
                      {taxMode === 'percent' ? 'Use ₹' : 'Use %'}
                    </button>
                  </div>
                </div>
                {taxMode === 'percent' ? (
                  <div className="relative">
                    <input
                      id="itemized-tax"
                      type="number"
                      inputMode="decimal"
                      min="0"
                      max="100"
                      step="0.01"
                      value={taxStr}
                      onChange={(e) => setTaxStr(e.target.value)}
                      className="input pr-7 text-sm"
                      placeholder="0"
                    />
                    <span className="text-muted absolute top-1/2 right-3 -translate-y-1/2 text-xs">
                      %
                    </span>
                  </div>
                ) : (
                  <AmountExpressionInput
                    id="itemized-tax"
                    compact
                    className="text-sm"
                    value={taxStr}
                    onChange={setTaxStr}
                    placeholder="0.00"
                  />
                )}
              </div>

              <div>
                <div className="mb-1 flex items-center justify-between">
                  <label htmlFor="itemized-tip" className="text-muted text-xs">
                    Tip / Service Charge ({tipMode === 'percent' ? '%' : '₹'})
                  </label>
                  <button
                    type="button"
                    onClick={() => {
                      setTipMode((m) => (m === 'paise' ? 'percent' : 'paise'));
                      setTipStr('');
                    }}
                    className="chip px-2 py-0.5 text-[11px] font-semibold"
                  >
                    {tipMode === 'paise' ? 'Use %' : 'Use ₹'}
                  </button>
                </div>
                {tipMode === 'percent' ? (
                  <div className="relative">
                    <input
                      id="itemized-tip"
                      type="number"
                      inputMode="decimal"
                      min="0"
                      max="100"
                      step="0.01"
                      value={tipStr}
                      onChange={(e) => setTipStr(e.target.value)}
                      className="input pr-7 text-sm"
                      placeholder="0"
                    />
                    <span className="text-muted absolute top-1/2 right-3 -translate-y-1/2 text-xs">
                      %
                    </span>
                  </div>
                ) : (
                  <AmountExpressionInput
                    id="itemized-tip"
                    compact
                    className="text-sm"
                    value={tipStr}
                    onChange={setTipStr}
                    placeholder="0.00"
                  />
                )}
              </div>

              <label className="text-secondary flex items-center gap-2 text-xs">
                <input
                  type="checkbox"
                  checked={applyTaxBeforeDiscount}
                  onChange={(e) => setApplyTaxBeforeDiscount(e.target.checked)}
                />
                Tax before discount
              </label>

              {itemizedComputation.error && (
                <p className="text-xs text-[rgb(var(--color-negative))]">
                  {itemizedComputation.error}
                </p>
              )}

              {itemizedComputation.result && (
                <div className="border-app space-y-1 border-t pt-2.5 text-xs">
                  <div className="flex justify-between">
                    <span className="text-muted">Items subtotal</span>
                    <span className="text-primary font-medium tabular-nums">
                      {formatINR(itemizedComputation.result.itemSubtotalPaise)}
                    </span>
                  </div>
                  {itemizedComputation.result.discountPaise > 0 && (
                    <div className="flex justify-between">
                      <span className="text-muted">Discount</span>
                      <span className="font-medium text-[rgb(var(--color-positive))] tabular-nums">
                        -{formatINR(itemizedComputation.result.discountPaise)}
                      </span>
                    </div>
                  )}
                  {itemizedComputation.result.taxPaise > 0 && (
                    <div className="flex justify-between">
                      <span className="text-muted">Tax / GST</span>
                      <span className="text-primary font-medium tabular-nums">
                        +{formatINR(itemizedComputation.result.taxPaise)}
                      </span>
                    </div>
                  )}
                  {itemizedComputation.result.tipPaise > 0 && (
                    <div className="flex justify-between">
                      <span className="text-muted">Tip / Service Charge</span>
                      <span className="text-primary font-medium tabular-nums">
                        +{formatINR(itemizedComputation.result.tipPaise)}
                      </span>
                    </div>
                  )}
                  <div className="border-app flex justify-between border-t pt-1.5 text-sm font-bold">
                    <span className="text-primary">Receipt total</span>
                    <span className="text-primary tabular-nums">
                      {formatINR(itemizedComputation.result.grandTotalPaise)}
                    </span>
                  </div>
                </div>
              )}
            </div>
          </div>
        )}

        {allocations && (
          <div>
            <p className="section-title mb-2">Split preview</p>
            <div className="card overflow-hidden p-0">
              {allocations.map((a) => {
                const pp = participantMap.get(a.userId)?.profile;
                return (
                  <div
                    key={a.userId}
                    className="border-app flex items-center gap-3 border-b px-4 py-2.5 last:border-0"
                  >
                    <Avatar src={pp?.avatar_url} name={pp?.display_name ?? a.userId} size={28} />
                    <span className="text-primary flex-1 text-sm">{pp?.display_name}</span>
                    <span className="text-primary text-sm font-semibold tabular-nums">
                      {formatINR(a.amountPaise)}
                    </span>
                  </div>
                );
              })}
            </div>
            {reconciled && (
              <p className="mt-1 text-right text-xs text-[rgb(var(--color-positive))]">
                ✓ Sums to {formatINR(effectiveTotalPaise)}
              </p>
            )}
          </div>
        )}

        {error && <ErrorMessage message={error} />}

        <button
          type="button"
          onClick={() => handleOpenConfirmation()}
          className="btn-primary w-full"
          disabled={saving || contactsLoading || !!contactsError || !reconciled}
        >
          {saving ? <Spinner size={18} /> : null}
          Save expense
        </button>
      </div>
      {renderConfirmModal()}
    </div>
  );
}
