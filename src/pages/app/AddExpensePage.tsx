import { useState, useEffect, useCallback, useRef, useMemo, lazy, Suspense } from 'react';
import { useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import Decimal from 'decimal.js';
import {
  Plus,
  Minus,
  ChevronDown,
  Calendar,
  Tag,
  StickyNote,
  Users,
  Search,
  WifiOff,
  Camera,
  Repeat,
  UserPlus,
  Share2,
  Check,
  X,
  RefreshCw,
  BookUser,
} from 'lucide-react';
import { useAuth } from '../../context/AuthContext';
import { supabase, db } from '../../lib/supabase';
import {
  buildContactHashesForInput,
  matchContactHashes,
  type SuggestedFriendProfile,
} from '../../lib/contacts';
import { getInviteUrl } from '../../lib/inviteUrl';
import {
  getConfiguredInviteOrigin,
  getPublicAppOrigin,
  isNativePlatform,
  openNativeAppSettings,
  pickNativeReceiptImage,
  triggerSuccessHaptic,
} from '../../lib/platform';
import {
  equalSplit,
  unequalSplit,
  percentageSplit,
  sharesSplit,
  adjustmentSplit,
  itemizedSplit,
  calculateItemizedWithExtras,
  validateMultiplePayers,
  allocateProportionally,
  sumPercentagesDecimal,
} from '../../lib/splits';
import { evaluateAmountExpression } from '../../lib/money';
import { formatINR } from '../../lib/formatINR';
import { CATEGORIES } from '../../lib/categories';
import { validateReceiptFile, type CompressedReceiptImage } from '../../lib/receiptImage';
import { PageHeader } from '../../components/layout/PageHeader';
import { Avatar } from '../../components/ui/Avatar';
import { Spinner } from '../../components/ui/Spinner';
import { ErrorMessage } from '../../components/ui/ErrorMessage';
import { AmountExpressionInput } from '../../components/ui/AmountExpressionInput';
import { SheetDialog } from '../../components/ui/SheetDialog';
import { checkQueueWarning, queueOfflineOperation } from '../../lib/offlineQueue';
import { CacheKey, invalidateLedgerCaches, readCache } from '../../lib/pageCache';
import { consumeRateLimit, formatRateLimitMessage, RATE_LIMITS } from '../../lib/rateLimiter';
import { toSafeErrorMessage } from '../../lib/errorMessages';
import type {
  Profile,
  Group,
  GroupMember,
  RecurringFrequency,
  GuestContact,
} from '../../types';
import { addDays, addMonths, addYears, format, parseISO } from 'date-fns';
import type {
  ExpenseClaimInviteItem,
  ExpenseSubmissionSuccessData,
} from './expense/ExpenseSuccessView';

const ItemizedSplitEditor = lazy(() =>
  import('./expense/ItemizedSplitEditor').then((m) => ({ default: m.ItemizedSplitEditor }))
);
const ExpenseSuccessView = lazy(() =>
  import('./expense/ExpenseSuccessView').then((m) => ({ default: m.ExpenseSuccessView }))
);
const ShareInviteModal = lazy(() =>
  import('../../components/ui/ShareInviteModal').then((m) => ({ default: m.ShareInviteModal }))
);
const ContactsImportSheet = lazy(() =>
  import('../../components/ui/ContactsImportSheet').then((m) => ({
    default: m.ContactsImportSheet,
  }))
);

type SplitMethod = 'equal' | 'unequal' | 'percentage' | 'shares' | 'adjustment' | 'itemized';

const ExpenseDecimal = Decimal.clone({ precision: 60, rounding: Decimal.ROUND_HALF_UP });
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

const QUICK_AMOUNTS = [100, 250, 500] as const;

const QUICK_TITLES: { label: string; category: string }[] = [
  { label: 'Dinner', category: 'Food & Drink' },
  { label: 'Cab', category: 'Transport' },
  { label: 'Groceries', category: 'Shopping' },
  { label: 'Coffee', category: 'Food & Drink' },
  { label: 'Rent', category: 'Accommodation' },
];

interface DuplicateExpenseState {
  duplicateFrom?: {
    title?: string;
    amountPaise?: number;
    category?: string | null;
    notes?: string | null;
    groupId?: string | null;
    splitMethod?: SplitMethod;
  };
}

interface StoredExpenseDraft {
  title?: string;
  amountStr?: string;
  expenseDate?: string;
  category?: string;
  notes?: string;
  splitMethod?: SplitMethod;
  selectedGroupId?: string | null;
  repeatEnabled?: boolean;
  repeatFrequency?: RecurringFrequency;
}

function readExpenseDraft(draftKey: string | null): StoredExpenseDraft | null {
  if (!draftKey || typeof window === 'undefined' || !window.sessionStorage) return null;
  try {
    const raw = window.sessionStorage.getItem(draftKey);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object' ? (parsed as StoredExpenseDraft) : null;
  } catch {
    return null;
  }
}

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

  for (let idx = 0; idx < lineItems.length; idx++) {
    const item = lineItems[idx]!;
    const label = item.name.trim() || `item ${idx + 1}`;
    const unitEval = evaluateAmountExpression(item.unitPriceStr);
    if (!item.name.trim()) {
      return {
        result: null,
        error: `Enter a name for item ${idx + 1}.`,
        itemPayloads: [],
      };
    }
    if (!Number.isFinite(item.quantity) || item.quantity <= 0) {
      return {
        result: null,
        error: `Enter a positive quantity for "${label}".`,
        itemPayloads: [],
      };
    }
    if (unitEval.paise === null || unitEval.paise <= 0) {
      return {
        result: null,
        error: `Enter a positive unit price for "${label}".`,
        itemPayloads: [],
      };
    }
    const total = computeLineItemTotalPaise(unitEval.paise, item.quantity);
    if (total <= 0) {
      return {
        result: null,
        error: `Item total must be positive for "${label}".`,
        itemPayloads: [],
      };
    }
    const validParticipants = item.participants.filter((p) => participantMap.has(p.userId));
    if (validParticipants.length === 0) {
      return {
        result: null,
        error: `Select at least one person for "${label}".`,
        itemPayloads: [],
      };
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
        ? allocateProportionally(extrasResult.discountPaise, itemShares, (w) => w, 'discountShares')
        : participantIds.map(() => 0);
    const discountedShares = participantIds.map((_, i) => itemShares[i]! - discountShares[i]!);
    const taxWeights = applyTaxBeforeDiscount ? itemShares : discountedShares;
    const taxShares =
      extrasResult.taxPaise > 0
        ? allocateProportionally(extrasResult.taxPaise, taxWeights, (w) => w, 'taxShares')
        : participantIds.map(() => 0);
    const tipShares =
      extrasResult.tipPaise > 0
        ? allocateProportionally(extrasResult.tipPaise, discountedShares, (w) => w, 'tipShares')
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
  const location = useLocation();
  const [searchParams] = useSearchParams();
  const groupIdParam = searchParams.get('groupId');
  const friendIdParam = searchParams.get('friendId');
  const shareTitleParam = searchParams.get('title');
  const shareTextParam = searchParams.get('text') || searchParams.get('notes');
  const shareUrlParam = searchParams.get('url');
  const hasShareTarget = Boolean(shareTitleParam || shareTextParam || shareUrlParam);

  const duplicateFrom = (location.state as DuplicateExpenseState | null)?.duplicateFrom;
  const draftStorageKey = user?.id ? `fs:draft:expense:${user.id}` : null;
  const restoredDraft = useMemo(
    () => (duplicateFrom || hasShareTarget ? null : readExpenseDraft(draftStorageKey)),
    // Intentionally read only on mount / user change; edits are synced back via sessionStorage.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [draftStorageKey]
  );

  const [selectedGroupId, setSelectedGroupId] = useState<string | null>(
    () => groupIdParam ?? duplicateFrom?.groupId ?? restoredDraft?.selectedGroupId ?? null
  );
  const [availableGroups, setAvailableGroups] = useState<Group[]>([]);
  const [groupSwitchNotice, setGroupSwitchNotice] = useState<string | null>(null);
  const [draftRestored, setDraftRestored] = useState(() =>
    Boolean(
      restoredDraft &&
      (restoredDraft.title ||
        restoredDraft.amountStr ||
        restoredDraft.notes ||
        restoredDraft.category)
    )
  );
  const [splitMethod, setSplitMethod] = useState<SplitMethod>(() => {
    const candidate = duplicateFrom?.splitMethod ?? restoredDraft?.splitMethod;
    return candidate && SPLIT_METHODS.some((m) => m.value === candidate) ? candidate : 'equal';
  });
  const [showExtraSplitModes, setShowExtraSplitModes] = useState(false);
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
  const [amountStr, setAmountStr] = useState(() => {
    if (duplicateFrom?.amountPaise && duplicateFrom.amountPaise > 0) {
      return formatPaiseForInput(duplicateFrom.amountPaise);
    }
    return restoredDraft?.amountStr ?? '';
  });
  const [title, setTitle] = useState(() => {
    if (duplicateFrom?.title) return duplicateFrom.title;
    if (shareTitleParam) return shareTitleParam;
    return restoredDraft?.title ?? '';
  });
  const [expenseDate, setExpenseDate] = useState(
    () => restoredDraft?.expenseDate || format(new Date(), 'yyyy-MM-dd')
  );
  const [category, setCategory] = useState(
    () => duplicateFrom?.category ?? restoredDraft?.category ?? ''
  );
  const [autoCategoryFromQuickTitle, setAutoCategoryFromQuickTitle] = useState(false);
  const [notes, setNotes] = useState(() => {
    if (duplicateFrom?.notes) return duplicateFrom.notes;
    if (hasShareTarget) {
      return [shareTextParam, shareUrlParam].filter(Boolean).join('\n');
    }
    return restoredDraft?.notes ?? '';
  });
  const [showAdvanced, setShowAdvanced] = useState(false);

  // Receipt photo attachment state
  const receiptInputRef = useRef<HTMLInputElement | null>(null);
  const [receiptFile, setReceiptFile] = useState<File | null>(null);
  const [receiptPreviewUrl, setReceiptPreviewUrl] = useState<string | null>(null);
  const [receiptError, setReceiptError] = useState<string | null>(null);
  const [photosPermissionBlocked, setPhotosPermissionBlocked] = useState(false);

  // Recurring bill state
  const [repeatEnabled, setRepeatEnabled] = useState(() => Boolean(restoredDraft?.repeatEnabled));
  const [repeatFrequency, setRepeatFrequency] = useState<RecurringFrequency>(
    () => restoredDraft?.repeatFrequency ?? 'monthly'
  );

  const submissionKey = useRef<{ fingerprint: string; key: string } | null>(null);
  const [queueWarning, setQueueWarning] = useState<string | null>(null);
  const [submissionSuccess, setSubmissionSuccess] = useState<ExpenseSubmissionSuccessData | null>(
    null
  );
  const [showQuickAddFriend, setShowQuickAddFriend] = useState(false);
  const [showInlineInviteModal, setShowInlineInviteModal] = useState(false);
  const [showContactsSheet, setShowContactsSheet] = useState(false);
  const [guestContacts, setGuestContacts] = useState<GuestContact[]>([]);
  const [suggestedFriends, setSuggestedFriends] = useState<SuggestedFriendProfile[]>([]);
  const [creatingQuickGuest, setCreatingQuickGuest] = useState(false);
  const [friendSearchQuery, setFriendSearchQuery] = useState('');
  const [friendSearchResults, setFriendSearchResults] = useState<Profile[]>([]);
  const [friendSearching, setFriendSearching] = useState(false);
  const [friendSearchError, setFriendSearchError] = useState<string | null>(null);
  const [sendingRequestId, setSendingRequestId] = useState<string | null>(null);
  const [sentRequestIds, setSentRequestIds] = useState<Set<string>>(() => new Set());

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

  const prevGroupIdParamRef = useRef<string | null>(groupIdParam);
  useEffect(() => {
    if (prevGroupIdParamRef.current !== groupIdParam) {
      prevGroupIdParamRef.current = groupIdParam;
      if (groupIdParam) {
        setSelectedGroupId(groupIdParam);
      }
    }
  }, [groupIdParam]);

  useEffect(() => {
    if (!draftStorageKey || typeof window === 'undefined' || !window.sessionStorage) return;
    if (submissionSuccess) {
      window.sessionStorage.removeItem(draftStorageKey);
      return;
    }
    const hasContent = Boolean(
      title.trim() || amountStr.trim() || notes.trim() || category || repeatEnabled
    );
    if (!hasContent) {
      window.sessionStorage.removeItem(draftStorageKey);
      return;
    }
    try {
      const payload: StoredExpenseDraft = {
        title,
        amountStr,
        expenseDate,
        category,
        notes,
        splitMethod,
        selectedGroupId,
        repeatEnabled,
        repeatFrequency,
      };
      window.sessionStorage.setItem(draftStorageKey, JSON.stringify(payload));
    } catch {
      // Best-effort draft persistence.
    }
  }, [
    draftStorageKey,
    title,
    amountStr,
    expenseDate,
    category,
    notes,
    splitMethod,
    selectedGroupId,
    repeatEnabled,
    repeatFrequency,
    submissionSuccess,
  ]);

  useEffect(() => {
    const hasUnsavedChanges =
      !submissionSuccess &&
      Boolean(title.trim() || amountStr.trim() || notes.trim() || receiptFile !== null);
    if (!hasUnsavedChanges) return;
    const handleBeforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', handleBeforeUnload);
    return () => window.removeEventListener('beforeunload', handleBeforeUnload);
  }, [title, amountStr, notes, receiptFile, submissionSuccess]);

  const handleGroupSelectionChange = (nextGroupId: string | null) => {
    const hasCustomSplit =
      splitMethod !== 'equal' ||
      participants.some(
        (p) => p.amountPaise || p.percentage || p.adjustmentPaise || (p.shares && p.shares !== 1)
      ) ||
      lineItems.some((item) => item.name.trim() || item.unitPriceStr.trim());
    if (hasCustomSplit && nextGroupId !== selectedGroupId) {
      setGroupSwitchNotice('Group changed — split reset to Equal for the new group members.');
      setSplitMethod('equal');
      setLineItems([
        { id: crypto.randomUUID(), name: '', quantity: 1, unitPriceStr: '', participants: [] },
      ]);
    } else {
      setGroupSwitchNotice(null);
    }
    setSelectedGroupId(nextGroupId);
  };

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

  useEffect(() => {
    if (!user) return;
    let cancelled = false;
    void (async () => {
      try {
        const res = await Promise.resolve(
          supabase
            .from('guest_contacts')
            .select('id, owner_id, display_name, contact_hint, claimed_by, created_at')
            .eq('owner_id', user.id)
        ).catch(() => ({ data: [], error: null }));
        if (!cancelled && !res.error && Array.isArray(res.data)) {
          setGuestContacts(
            (res.data as unknown as GuestContact[]).filter((g) => !g.claimed_by)
          );
        }
      } catch {
        // Non-blocking guest contacts read
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [user]);

  useEffect(() => {
    if (!showQuickAddFriend || !user || typeof db?.rpc !== 'function') return;
    let cancelled = false;
    void (async () => {
      try {
        const { data: sugData, error: sugErr } = await db.rpc('get_suggested_friends');
        if (!cancelled && !sugErr && Array.isArray(sugData)) {
          setSuggestedFriends(sugData as SuggestedFriendProfile[]);
        }
      } catch {
        // Non-blocking suggestions
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [showQuickAddFriend, user]);

  useEffect(() => {
    if (!showQuickAddFriend || !user) return;
    const trimmed = friendSearchQuery.trim();
    if (trimmed.length < 2) {
      setFriendSearchResults([]);
      setFriendSearchError(null);
      setFriendSearching(false);
      return;
    }

    let cancelled = false;
    const timer = window.setTimeout(() => {
      void (async () => {
        setFriendSearching(true);
        setFriendSearchError(null);
        try {
          let results: Profile[] = [];
          const contactHashes = await buildContactHashesForInput(trimmed).catch(() => []);
          if (contactHashes.length > 0 && typeof db?.rpc === 'function') {
            const matched = await matchContactHashes(contactHashes);
            results = matched.map((m) => ({
              id: m.id,
              username: m.username,
              display_name: m.display_name,
              avatar_url: m.avatar_url,
            })) as unknown as Profile[];
          }
          if (results.length === 0 && contactHashes.length === 0) {
            if (typeof db?.rpc === 'function') {
              const { data, error: rpcErr } = await db.rpc('search_discoverable_profiles', {
                p_prefix: trimmed,
              });
              if (rpcErr) throw rpcErr;
              results = (data ?? []) as unknown as Profile[];
            } else {
              const cleanPrefix = trimmed.replace(/^@+/, '').replace(/[\\%_]/g, '\\$&');
              const { data, error: queryErr } = await supabase
                .from('discoverable_profiles')
                .select('id, username, display_name, avatar_url')
                .ilike('username', `${cleanPrefix}%`)
                .neq('id', user.id)
                .limit(10);
              if (queryErr) throw queryErr;
              results = (data ?? []) as unknown as Profile[];
            }
          }
          if (!cancelled) {
            setFriendSearchResults(results.filter((p) => p.id !== user.id));
          }
        } catch {
          if (!cancelled) {
            setFriendSearchError('Could not search users right now. Try sharing an invite link.');
            setFriendSearchResults([]);
          }
        } finally {
          if (!cancelled) setFriendSearching(false);
        }
      })();
    }, 280);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [friendSearchQuery, showQuickAddFriend, user]);

  const handleQuickSendFriendRequest = async (receiverId: string) => {
    if (!user || sendingRequestId) return;
    setSendingRequestId(receiverId);
    setFriendSearchError(null);
    try {
      let sendErr: unknown = null;
      if (typeof db?.rpc === 'function') {
        const res = await db.rpc('send_friend_request', { p_receiver_id: receiverId });
        sendErr = res.error;
      } else {
        const res = await db
          .from('friend_requests')
          .insert({ sender_id: user.id, receiver_id: receiverId });
        sendErr = res.error;
      }
      if (sendErr) {
        setFriendSearchError(
          toSafeErrorMessage(sendErr, 'Could not send request. Try sharing an invite link.')
        );
        return;
      }
      setSentRequestIds((prev) => new Set(prev).add(receiverId));
      invalidateLedgerCaches(user.id);
    } catch {
      setFriendSearchError('Could not send request right now.');
    } finally {
      setSendingRequestId(null);
    }
  };

  const guestToVirtualProfile = useCallback(
    (g: GuestContact): Profile => ({
      id: `guest:${g.id}`,
      username: 'off_app',
      display_name: g.display_name,
      avatar_url: null,
      bio: g.contact_hint,
      upi_id: null,
      created_at: g.created_at,
      updated_at: g.created_at,
      deleted_at: null,
    }),
    []
  );

  const guestVirtualProfiles = useMemo(
    () => guestContacts.map(guestToVirtualProfile),
    [guestContacts, guestToVirtualProfile]
  );

  const allSelectableProfiles = useMemo(
    () => [...availableProfiles, ...guestVirtualProfiles],
    [availableProfiles, guestVirtualProfiles]
  );

  const addGuestAndInclude = useCallback(
    (g: GuestContact) => {
      setGuestContacts((prev) => (prev.some((x) => x.id === g.id) ? prev : [...prev, g]));
      const virt = guestToVirtualProfile(g);
      setParticipants((prev) =>
        prev.some((p) => p.userId === virt.id) ? prev : [...prev, { userId: virt.id, profile: virt }]
      );
    },
    [guestToVirtualProfile]
  );

  const handleQuickAddGuestFromExpense = async (rawInput: string) => {
    const clean = rawInput.trim().replace(/^@+/, '');
    if (!clean || !user || typeof db?.rpc !== 'function' || creatingQuickGuest) return;
    setCreatingQuickGuest(true);
    setFriendSearchError(null);
    try {
      const contactHashes = await buildContactHashesForInput(clean).catch(() => []);
      const isContactString = contactHashes.length > 0;
      const displayName = clean.slice(0, 60);
      const contactHint = isContactString ? clean.slice(0, 100) : null;
      const payload: {
        p_display_name: string;
        p_contact_hint: string | null;
        p_contact_hash?: string;
      } = {
        p_display_name: displayName,
        p_contact_hint: contactHint,
      };
      if (contactHashes[0]) payload.p_contact_hash = contactHashes[0];
      const { data: guestId, error: gErr } = await db.rpc('create_guest_contact', payload);
      if (gErr || !guestId) throw gErr ?? new Error('Could not create contact');
      addGuestAndInclude({
        id: guestId,
        owner_id: user.id,
        display_name: displayName,
        contact_hint: contactHint,
        created_at: new Date().toISOString(),
      });
      setFriendSearchQuery('');
      setShowQuickAddFriend(false);
    } catch (err) {
      setFriendSearchError(toSafeErrorMessage(err, 'Could not add off-app friend.'));
    } finally {
      setCreatingQuickGuest(false);
    }
  };

  const participantMap = useMemo(
    () => new Map(participants.map((p) => [p.userId, p])),
    [participants]
  );

  const filteredProfiles = useMemo(() => {
    const q = participantQuery.trim().toLowerCase();
    if (!q) return allSelectableProfiles;
    return allSelectableProfiles.filter(
      (p) =>
        p.display_name.toLowerCase().includes(q) ||
        (p.username && p.username.toLowerCase().includes(q))
    );
  }, [allSelectableProfiles, participantQuery]);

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
      if (p.id.startsWith('guest:')) {
        setPayers((prev) => {
          const next = prev.filter((x) => x.userId !== p.id);
          return next.length > 0 || !profile
            ? next
            : [{ userId: profile.id, profile, amountStr: '' }];
        });
      }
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
        : { result: null, error: null, itemPayloads: [] },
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

  const allocations = useMemo(
    () => computeAllocationsFor(splitMethod, effectiveTotalPaise),
    [splitMethod, effectiveTotalPaise, computeAllocationsFor]
  );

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
    const currentSum = sumPercentagesDecimal(participants.map((p) => p.percentage ?? 0));
    const remainingDec = new ExpenseDecimal(100)
      .minus(currentSum.toString())
      .toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
    if (remainingDec.lte(0)) return;
    const targetIdx = participants.findIndex(
      (p) => p.percentage === undefined || p.percentage === 0
    );
    const idx = targetIdx !== -1 ? targetIdx : participants.length - 1;
    setParticipants((prev) =>
      prev.map((p, i) => {
        if (i !== idx) return p;
        const nextPct = new ExpenseDecimal((p.percentage ?? 0).toString())
          .plus(remainingDec)
          .toDecimalPlaces(2, Decimal.ROUND_HALF_UP)
          .toNumber();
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

  const handleSave = async (
    methodOverride?: SplitMethod,
    options?: {
      compressedReceipt?: CompressedReceiptImage | null;
      receiptCompressionFailed?: boolean;
    }
  ): Promise<boolean> => {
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
      const guestAllocations = computedAllocations.filter((a) => a.userId.startsWith('guest:'));
      const appAllocations = computedAllocations.filter((a) => !a.userId.startsWith('guest:'));

      const buildClaimInvitesForGuests = async (
        items: { guestId: string; sharePaise: number; paidByOwner: boolean }[]
      ): Promise<ExpenseClaimInviteItem[]> => {
        const contactById = new Map(guestContacts.map((g) => [g.id, g]));
        const out: ExpenseClaimInviteItem[] = [];
        for (const item of items) {
          const gc = contactById.get(item.guestId);
          if (!gc) continue;
          let inviteUrl: string | null = null;
          try {
            if (typeof db?.rpc === 'function') {
              const { data: tok } = await db.rpc('get_or_create_invite_token', {
                p_type: 'friend',
                p_target_id: null,
                p_target_guest_id: gc.id,
                p_force_new: false,
              });
              if (typeof tok === 'string' && tok.length >= 16) {
                inviteUrl = getInviteUrl(
                  tok,
                  getConfiguredInviteOrigin(),
                  getPublicAppOrigin(),
                  import.meta.env.PROD
                );
              }
            }
          } catch {
            // Still allow WhatsApp summary even if token generation failed
          }
          out.push({
            guestId: gc.id,
            guestName: gc.display_name,
            sharePaise: item.sharePaise,
            paidByOwner: item.paidByOwner,
            contactHint: gc.contact_hint ?? null,
            inviteUrl,
          });
        }
        return out;
      };

      if (guestAllocations.length > 0) {
        if (!navigator.onLine) {
          setError('Splits with off-app guests require an internet connection to save.');
          return false;
        }
        const guestMap = new Map(guestContacts.map((g) => [`guest:${g.id}`, g]));
        const appOnlyParticipants = appAllocations.filter((a) => a.userId !== user.id);
        const guestPayerSelected = payerAmounts.some((p) => p.userId.startsWith('guest:'));

        if (appOnlyParticipants.length === 0 && guestAllocations.length === 1) {
          if (payerAmounts.length > 1) {
            setError('Pick a single payer for a 1-on-1 off-app friend split.');
            return false;
          }
          const gAlloc = guestAllocations[0]!;
          const gContact = guestMap.get(gAlloc.userId);
          if (!gContact) {
            setError('Selected guest contact could not be found.');
            return false;
          }
          const paidByOwner = payerAmounts[0]?.userId !== gAlloc.userId;
          if (paidByOwner && gAlloc.amountPaise <= 0) {
            setError('Off-app friend share must be greater than ₹0 when you pay.');
            return false;
          }
          if (!paidByOwner && gAlloc.amountPaise >= targetTotalPaise) {
            setError('Your share must be greater than ₹0 when the off-app friend pays.');
            return false;
          }
          const { data: guestExpId, error: geErr } = await db.rpc('add_guest_expense', {
            p_guest_id: gContact.id,
            p_title: title.trim(),
            p_total_paise: targetTotalPaise,
            p_guest_share_paise: gAlloc.amountPaise,
            p_paid_by_owner: paidByOwner,
            p_expense_date: expenseDate,
            p_group_id: selectedGroupId,
            p_category: category || null,
            p_notes: notes || null,
          });
          if (geErr || !guestExpId) {
            setError(toSafeErrorMessage(geErr, 'Could not save split with off-app friend.'));
            return false;
          }
          const claimInvites = await buildClaimInvitesForGuests([
            {
              guestId: gContact.id,
              sharePaise: paidByOwner ? gAlloc.amountPaise : targetTotalPaise - gAlloc.amountPaise,
              paidByOwner,
            },
          ]);
          invalidateLedgerCaches(user.id);
          if (typeof window !== 'undefined') {
            window.dispatchEvent(new CustomEvent('fs:ledger-updated'));
          }
          void triggerSuccessHaptic();
          setSubmissionSuccess({
            id: guestExpId,
            title: title.trim(),
            totalPaise: targetTotalPaise,
            userSharePaise: userShare,
            isGuestLedgerOnly: true,
            claimInvites,
          });
          return true;
        }

        if (guestPayerSelected) {
          setError('For splits with multiple friends or guests, pick an in-app user as payer.');
          return false;
        }

        const positiveGuests = guestAllocations.filter((g) => g.amountPaise > 0);
        if (positiveGuests.length === 0) {
          setError('Select a share greater than ₹0 for off-app friends or remove them from the split.');
          return false;
        }

        if (appOnlyParticipants.length === 0) {
          // Pure multi-guest split paid by current user
          const claimItems: { guestId: string; sharePaise: number; paidByOwner: boolean }[] = [];
          for (const gAlloc of positiveGuests) {
            const gId = gAlloc.userId.slice('guest:'.length);
            const { error: geErr } = await db.rpc('add_guest_expense', {
              p_guest_id: gId,
              p_title: title.trim(),
              p_total_paise: targetTotalPaise,
              p_guest_share_paise: gAlloc.amountPaise,
              p_paid_by_owner: true,
              p_expense_date: expenseDate,
              p_group_id: selectedGroupId,
              p_category: category || null,
              p_notes: notes || null,
            });
            if (geErr) {
              setError(toSafeErrorMessage(geErr, 'Could not save guest split.'));
              return false;
            }
            claimItems.push({ guestId: gId, sharePaise: gAlloc.amountPaise, paidByOwner: true });
          }
          const claimInvites = await buildClaimInvitesForGuests(claimItems);
          invalidateLedgerCaches(user.id);
          if (typeof window !== 'undefined') {
            window.dispatchEvent(new CustomEvent('fs:ledger-updated'));
          }
          void triggerSuccessHaptic();
          setSubmissionSuccess({
            id: idempotencyKey,
            title: title.trim(),
            totalPaise: targetTotalPaise,
            userSharePaise: userShare,
            isGuestLedgerOnly: true,
            claimInvites,
          });
          return true;
        }

        // Mixed split: record app shares cleanly (fronting guest shares onto creator) + link guest rows
        const frontedGuestPaise = positiveGuests.reduce((sum, g) => sum + g.amountPaise, 0);
        const mixedShares = expenseShares.filter((s) => !s.userId.startsWith('guest:'));
        const ownerIdx = mixedShares.findIndex((s) => s.userId === user.id);
        if (ownerIdx >= 0) {
          mixedShares[ownerIdx] = {
            ...mixedShares[ownerIdx]!,
            amountPaise: mixedShares[ownerIdx]!.amountPaise + frontedGuestPaise,
            percentage: null,
            shareWeight: null,
          };
        } else {
          mixedShares.push({
            userId: user.id,
            amountPaise: frontedGuestPaise,
            percentage: null,
            shareWeight: null,
          });
        }
        const { data: mixedExpId, error: mixedErr } = await db.rpc(
          'create_expense_with_records',
          {
            p_expense: {
              ...expenseInput,
              split_method: 'unequal',
              idempotency_key: idempotencyKey,
            },
            p_payers: payerAmounts,
            p_shares: mixedShares,
          }
        );
        if (mixedErr || typeof mixedExpId !== 'string' || !mixedExpId) {
          setError(toSafeErrorMessage(mixedErr, 'Could not save mixed split. Please retry.'));
          return false;
        }
        const claimItems: { guestId: string; sharePaise: number; paidByOwner: boolean }[] = [];
        for (const gAlloc of positiveGuests) {
          const gId = gAlloc.userId.slice('guest:'.length);
          const { error: geErr } = await db.rpc('add_guest_expense', {
            p_guest_id: gId,
            p_title: title.trim(),
            p_total_paise: targetTotalPaise,
            p_guest_share_paise: gAlloc.amountPaise,
            p_paid_by_owner: true,
            p_expense_date: expenseDate,
            p_group_id: selectedGroupId,
            p_category: category || null,
            p_notes: notes || null,
            p_linked_expense_id: mixedExpId,
          });
          if (geErr) {
            setError(toSafeErrorMessage(geErr, 'Primary split saved, but guest share link failed.'));
            return false;
          }
          claimItems.push({ guestId: gId, sharePaise: gAlloc.amountPaise, paidByOwner: true });
        }
        const claimInvites = await buildClaimInvitesForGuests(claimItems);
        invalidateLedgerCaches(user.id);
        if (typeof window !== 'undefined') {
          window.dispatchEvent(new CustomEvent('fs:ledger-updated'));
        }
        void triggerSuccessHaptic();
        setSubmissionSuccess({
          id: mixedExpId,
          title: title.trim(),
          totalPaise: targetTotalPaise,
          userSharePaise: userShare,
          claimInvites,
        });
        return true;
      }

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
        void triggerSuccessHaptic();
        setSubmissionSuccess({
          id: idempotencyKey,
          title: title.trim(),
          totalPaise: targetTotalPaise,
          userSharePaise: userShare,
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
      if (options?.receiptCompressionFailed) {
        receiptWarning = 'Expense saved, but receipt photo upload failed.';
      } else if (receiptFile || options?.compressedReceipt) {
        try {
          let compressed = options?.compressedReceipt ?? null;
          if (!compressed && receiptFile) {
            const { compressReceiptImage } = await import('../../lib/receiptImage');
            compressed = await compressReceiptImage(receiptFile);
          }
          if (compressed) {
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
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('fs:ledger-updated'));
      }
      void triggerSuccessHaptic();
      setSubmissionSuccess({
        id: expenseId,
        title: title.trim(),
        totalPaise: targetTotalPaise,
        userSharePaise: userShare,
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

  if (submissionSuccess) {
    return (
      <Suspense
        fallback={
          <div className="bg-app flex min-h-[100dvh] items-center justify-center">
            <Spinner />
          </div>
        }
      >
        <ExpenseSuccessView
          submissionSuccess={submissionSuccess}
          onViewExpense={(expenseId) => navigate(`/expenses/${expenseId}`, { replace: true })}
          onDone={() => navigate('/', { replace: true })}
        />
      </Suspense>
    );
  }

  const remainingPayerPaise = effectiveTotalPaise - payerAllocatedSumPaise;
  const allocationSum = allocations?.reduce((a, b) => a + b.amountPaise, 0) ?? 0;
  const payerMatchesEffective = Boolean(validatePayersForTotal(effectiveTotalPaise));
  const reconciled =
    allocations !== null &&
    effectiveTotalPaise > 0 &&
    allocationSum === effectiveTotalPaise &&
    payerMatchesEffective;
  const unequalCurrentSum = participants.reduce((sum, p) => sum + (p.amountPaise ?? 0), 0);
  const pctCurrentSum = sumPercentagesDecimal(participants.map((p) => p.percentage ?? 0));
  const pctMatches100 = new ExpenseDecimal(pctCurrentSum).minus(100).abs().lte('0.0001');
  const pctRemaining = new ExpenseDecimal(100).minus(pctCurrentSum.toString()).toNumber();
  const isAdvancedSplit =
    splitMethod === 'shares' || splitMethod === 'adjustment' || splitMethod === 'itemized';

  return (
    <div className="bg-app min-h-[100dvh]">
      <PageHeader title="Add expense" back />
      <div className="page-content space-y-4 pt-3">
        {draftRestored && (
          <div
            role="status"
            className="flex items-center justify-between gap-2 rounded-xl border border-[rgb(var(--color-border))] bg-[rgb(var(--color-bg-secondary))] px-3 py-2 text-xs"
          >
            <span className="text-secondary">Draft restored from this session.</span>
            <button
              type="button"
              onClick={() => {
                setTitle('');
                setAmountStr('');
                setCategory('');
                setNotes('');
                setSplitMethod('equal');
                setRepeatEnabled(false);
                setDraftRestored(false);
                if (draftStorageKey && window.sessionStorage) {
                  window.sessionStorage.removeItem(draftStorageKey);
                }
              }}
              className="font-semibold text-[rgb(var(--color-accent-text))] hover:underline"
            >
              Discard
            </button>
          </div>
        )}
        {groupSwitchNotice && (
          <div
            role="status"
            className="rounded-xl border border-[rgb(var(--color-pending)/0.35)] bg-[rgb(var(--color-pending)/0.08)] px-3 py-2 text-xs text-[rgb(var(--color-pending))]"
          >
            {groupSwitchNotice}
          </div>
        )}
        {contactsError && (
          <ErrorMessage message={contactsError} retry={() => void loadContacts()} />
        )}
        {usingOfflineCache && (
          <div
            role="status"
            className="flex items-center gap-2 rounded-xl border border-[rgb(var(--color-border))] bg-[rgb(var(--color-bg-secondary))] px-3 py-2 text-xs text-[rgb(var(--color-text-secondary))]"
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
            className="rounded-xl border border-[rgb(var(--color-pending)/0.35)] bg-[rgb(var(--color-pending)/0.08)] p-3 text-xs text-[rgb(var(--color-pending))]"
          >
            {queueWarning}
          </div>
        )}

        {/* Core Amount & Description Composer */}
        <div className="card space-y-4 rounded-3xl p-5">
          {splitMethod !== 'itemized' && (
            <div>
              <div className="mb-2 flex items-center justify-between gap-2">
                <label htmlFor="expense-amount" className="section-title">
                  Amount
                </label>
                <span aria-live="polite">{renderNetImpactPill(netImpactPaise)}</span>
              </div>
              <AmountExpressionInput
                id="expense-amount"
                value={amountStr}
                onChange={setAmountStr}
                className="h-14 text-[28px] font-extrabold tracking-[-0.03em] sm:text-[28px]"
                placeholder="0.00"
              />
              <div className="mt-2.5 flex flex-wrap gap-1.5">
                {QUICK_AMOUNTS.map((amt) => (
                  <button
                    key={amt}
                    type="button"
                    onClick={() => handleQuickAddAmount(amt)}
                    className="chip"
                  >
                    +₹{amt}
                  </button>
                ))}
              </div>
            </div>
          )}

          <div>
            <label htmlFor="expense-title" className="section-title mb-1.5 block">
              Description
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
            {!title && (
              <div className="mt-2.5 flex flex-wrap gap-1.5">
                {QUICK_TITLES.map((qt) => (
                  <button
                    key={qt.label}
                    type="button"
                    aria-pressed={title === qt.label}
                    onClick={() => handleQuickTitle(qt)}
                    className="chip"
                  >
                    {qt.label}
                  </button>
                ))}
              </div>
            )}
          </div>

          {!groupIdParam && availableGroups.length > 0 && (
            <div>
              <label htmlFor="expense-group" className="section-title mb-1.5 block">
                Group (optional)
              </label>
              <select
                id="expense-group"
                value={selectedGroupId ?? ''}
                onChange={(e) => handleGroupSelectionChange(e.target.value || null)}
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
        </div>

        {/* Participants & Payers */}
        <div className="card space-y-4">
          <div className="flex items-center justify-between">
            <label className="section-title flex items-center gap-1.5">
              <Users size={12} aria-hidden="true" />
              Participants ({participants.length})
            </label>
            {availableProfiles.length > 1 && (
              <div className="flex items-center gap-2.5">
                {participants.length < availableProfiles.length && (
                  <button
                    type="button"
                    onClick={() =>
                      setParticipants(availableProfiles.map((p) => ({ userId: p.id, profile: p })))
                    }
                    className="accent text-xs font-semibold hover:underline"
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
                    className="text-muted hover:text-primary text-xs font-medium"
                  >
                    Clear
                  </button>
                )}
              </div>
            )}
          </div>

          {allSelectableProfiles.length > 6 && (
            <div className="relative">
              <Search
                size={14}
                className="text-muted pointer-events-none absolute top-1/2 left-3.5 -translate-y-1/2"
              />
              <input
                type="text"
                value={participantQuery}
                onChange={(e) => setParticipantQuery(e.target.value)}
                className="input pl-9 text-sm"
                placeholder="Filter friends…"
                aria-label="Filter participants"
              />
            </div>
          )}

          <div className="flex flex-wrap gap-2">
            {filteredProfiles.map((p) => {
              const selected = participantMap.has(p.id);
              const isGuest = p.id.startsWith('guest:');
              return (
                <button
                  key={p.id}
                  type="button"
                  aria-pressed={selected}
                  onClick={() => toggleParticipant(p)}
                  className={`flex items-center gap-1.5 rounded-full px-3 py-1.5 text-[13px] font-medium transition-all active:scale-96 ${
                    selected
                      ? 'bg-[rgb(var(--color-accent))] text-white shadow-xs'
                      : 'bg-tertiary text-secondary hover:text-primary'
                  }`}
                >
                  <Avatar src={p.avatar_url} name={p.display_name} size={20} />
                  <span>{p.display_name}</span>
                  {isGuest && (
                    <span
                      className={`rounded-full px-1.5 py-0.5 text-[10px] font-semibold ${
                        selected ? 'bg-white/20 text-white' : 'bg-black/10 text-muted dark:bg-white/10'
                      }`}
                    >
                      Off-app
                    </span>
                  )}
                </button>
              );
            })}
            <button
              type="button"
              onClick={() => {
                setFriendSearchQuery('');
                setFriendSearchResults([]);
                setFriendSearchError(null);
                setShowQuickAddFriend(true);
              }}
              className="flex items-center gap-1.5 rounded-full border border-dashed border-[rgb(var(--color-accent)/0.5)] bg-[rgb(var(--color-accent)/0.08)] px-3 py-1.5 text-[13px] font-semibold text-[rgb(var(--color-accent-text))] transition-colors hover:bg-[rgb(var(--color-accent)/0.14)] active:scale-96"
            >
              <UserPlus size={14} aria-hidden="true" />
              Add friend
            </button>
          </div>

          {allSelectableProfiles.length <= 1 && !contactsLoading && (
            <p className="text-muted text-xs leading-relaxed">
              Tap <span className="text-primary font-semibold">Add friend</span> above to pick from
              contacts, add someone off-app, or share a QR link without losing your draft.
            </p>
          )}

          <div className="border-t border-[var(--surface-glass-border)] pt-3.5">
            <p className="section-title mb-2.5">Paid by</p>
            <div className="flex flex-wrap gap-2">
              {(participants.length === 2 &&
              participants.some((p) => p.userId.startsWith('guest:')) &&
              participants.some((p) => p.userId === user?.id)
                ? allSelectableProfiles.filter((p) =>
                    participants.some((sel) => sel.userId === p.id)
                  )
                : availableProfiles
              ).map((p) => {
                const selected = payers.some((x) => x.userId === p.id);
                return (
                  <button
                    key={p.id}
                    type="button"
                    aria-pressed={selected}
                    onClick={() => togglePayer(p)}
                    className={`flex items-center gap-1.5 rounded-full px-3 py-1.5 text-[13px] font-medium transition-all active:scale-96 ${
                      selected
                        ? 'bg-[rgb(var(--color-positive)/0.16)] text-[rgb(var(--color-positive))] ring-1 ring-[rgb(var(--color-positive)/0.45)]'
                        : 'bg-tertiary text-secondary hover:text-primary'
                    }`}
                  >
                    <Avatar src={p.avatar_url} name={p.display_name} size={20} />
                    {p.display_name}
                  </button>
                );
              })}
            </div>
            {payers.length > 1 && (
              <div className="mt-3 space-y-2 rounded-2xl bg-[rgb(var(--color-bg-tertiary)/0.5)] p-3">
                <div className="flex items-center justify-between gap-2">
                  <p
                    className={`text-xs font-medium tabular-nums ${
                      remainingPayerPaise === 0 && effectiveTotalPaise > 0
                        ? 'text-[rgb(var(--color-positive))]'
                        : 'text-[rgb(var(--color-negative))]'
                    }`}
                  >
                    {remainingPayerPaise === 0 && effectiveTotalPaise > 0
                      ? `✓ Payers match total (${formatINR(effectiveTotalPaise)})`
                      : remainingPayerPaise > 0
                        ? `Remaining: ${formatINR(remainingPayerPaise)}`
                        : `Over by ${formatINR(Math.abs(remainingPayerPaise))}`}
                  </p>
                  <button
                    type="button"
                    onClick={() => splitPayersEvenly(effectiveTotalPaise)}
                    disabled={effectiveTotalPaise <= 0}
                    className="chip text-xs font-semibold text-[rgb(var(--color-accent-text))] disabled:opacity-40"
                  >
                    Split evenly
                  </button>
                </div>
                {payers.map((payer) => (
                  <div key={payer.userId} className="flex items-center gap-2">
                    <Avatar
                      src={payer.profile.avatar_url}
                      name={payer.profile.display_name}
                      size={26}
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
        </div>

        {/* Inline Split Method Bar */}
        <div className="card space-y-3.5">
          <div className="flex items-center justify-between gap-2">
            <span className="section-title">Split method</span>
            <button
              type="button"
              onClick={() => setShowExtraSplitModes((v) => !v)}
              className="accent text-xs font-semibold hover:underline"
              aria-expanded={showExtraSplitModes || isAdvancedSplit}
            >
              {showExtraSplitModes || isAdvancedSplit ? 'Simple splits' : 'More split modes'}
            </button>
          </div>
          <div className="segmented grid-cols-3 gap-1">
            {SPLIT_METHODS.filter(
              (m) =>
                m.value === 'equal' ||
                m.value === 'unequal' ||
                m.value === 'percentage' ||
                showExtraSplitModes ||
                isAdvancedSplit
            ).map((m) => (
              <button
                key={m.value}
                type="button"
                aria-pressed={splitMethod === m.value}
                onClick={() => setSplitMethod(m.value)}
                className={`segmented-item px-2 py-2 text-xs transition-all ${
                  splitMethod === m.value
                    ? 'segmented-item-active'
                    : 'text-secondary hover:text-primary'
                }`}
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
                <span className="text-primary min-w-0 flex-1 truncate text-sm">
                  {p.profile.display_name}
                </span>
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
                <span className="text-primary min-w-0 flex-1 truncate text-sm">
                  {p.profile.display_name}
                </span>
                <div className="relative w-24">
                  <input
                    type="number"
                    inputMode="decimal"
                    aria-label={`Percentage for ${p.profile.display_name}`}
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
              {pctRemaining > 0.0001 ? (
                <button
                  type="button"
                  onClick={handleAutoFillPercentage}
                  className="chip text-xs font-semibold text-[rgb(var(--color-accent))]"
                >
                  Auto-fill remaining ({pctRemaining.toFixed(1)}%)
                </button>
              ) : (
                <span />
              )}
              <p
                className={`text-right text-xs tabular-nums ${pctMatches100 ? 'text-[rgb(var(--color-positive))]' : 'text-[rgb(var(--color-negative))]'}`}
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
                <span className="text-primary min-w-0 flex-1 truncate text-sm">
                  {p.profile.display_name}
                </span>
                <div className="flex flex-shrink-0 items-center gap-1">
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
          <Suspense
            fallback={
              <div className="card flex items-center justify-center py-8">
                <Spinner />
              </div>
            }
          >
            <ItemizedSplitEditor
              participants={participants}
              lineItems={lineItems}
              discountStr={discountStr}
              taxStr={taxStr}
              taxMode={taxMode}
              tipStr={tipStr}
              tipMode={tipMode}
              applyTaxBeforeDiscount={applyTaxBeforeDiscount}
              itemizedResult={itemizedComputation.result}
              itemizedError={itemizedComputation.error}
              computeLineItemTotalPaise={computeLineItemTotalPaise}
              formatPaiseForInput={formatPaiseForInput}
              onSetLineItems={setLineItems}
              onUpdateLineItem={updateLineItem}
              onToggleLineItemParticipant={toggleLineItemParticipant}
              onSetLineItemAllParticipants={setLineItemAllParticipants}
              onUpdateLineItemAllocation={updateLineItemAllocation}
              onChangeDiscountStr={setDiscountStr}
              onChangeTaxStr={setTaxStr}
              onChangeTaxMode={setTaxMode}
              onChangeTipStr={setTipStr}
              onChangeTipMode={setTipMode}
              onChangeApplyTaxBeforeDiscount={setApplyTaxBeforeDiscount}
            />
          </Suspense>
        )}

        {allocations && (
          <div>
            <p className="section-title mb-2">Breakdown</p>
            <div className="overflow-hidden rounded-xl border border-[rgb(var(--color-border))]">
              {allocations.map((a) => {
                const pp = participantMap.get(a.userId)?.profile;
                return (
                  <div
                    key={a.userId}
                    className="border-app flex items-center gap-3 border-b px-3.5 py-2 last:border-0"
                  >
                    <Avatar src={pp?.avatar_url} name={pp?.display_name ?? a.userId} size={24} />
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
        </div>

        {/* Tucked More Options (Receipt photo, Repeat bill, Date, Category, Notes) */}
        <div className="card">
          <button
            type="button"
            aria-expanded={showAdvanced}
            onClick={() => setShowAdvanced(!showAdvanced)}
            className="text-secondary flex w-full items-center justify-between text-sm font-medium"
          >
            <span>More options (receipt, repeat, notes)</span>
            <ChevronDown
              size={16}
              className={`transition-transform ${showAdvanced ? 'rotate-180' : ''}`}
            />
          </button>

          {showAdvanced && (
            <div className="mt-4 space-y-4 border-t border-[rgb(var(--color-border))] pt-4">
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div>
                  <label htmlFor="expense-date" className="text-muted mb-1 block text-xs">
                    <Calendar size={12} className="mr-1 inline" />
                    Date
                  </label>
                  <input
                    id="expense-date"
                    type="date"
                    value={expenseDate}
                    onChange={(e) => setExpenseDate(e.target.value)}
                    className="input"
                  />
                </div>
                <div>
                  <label htmlFor="expense-category" className="text-muted mb-1 block text-xs">
                    <Tag size={12} className="mr-1 inline" />
                    Category
                  </label>
                  <select
                    id="expense-category"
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
              </div>

              <div>
                <label htmlFor="expense-notes" className="text-muted mb-1 block text-xs">
                  <StickyNote size={12} className="mr-1 inline" />
                  Notes
                </label>
                <textarea
                  id="expense-notes"
                  value={notes}
                  onChange={(e) => setNotes(e.target.value)}
                  className="input"
                  rows={2}
                  placeholder="Optional"
                  maxLength={500}
                />
              </div>

              {/* Receipt Photo Attachment */}
              <div className="rounded-xl border border-[rgb(var(--color-border))] p-3">
                <div className="flex items-center justify-between gap-2">
                  <label
                    htmlFor="expense-receipt-input"
                    onClick={(event) => {
                      if (isNativePlatform()) {
                        event.preventDefault();
                        void handlePickReceipt();
                      }
                    }}
                    className="text-primary flex cursor-pointer items-center gap-2 text-sm font-medium"
                  >
                    <Camera size={16} className="text-[rgb(var(--color-accent-text))]" />
                    <span>Attach receipt</span>
                  </label>
                  <input
                    ref={receiptInputRef}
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
                        setPhotosPermissionBlocked(false);
                      }}
                      className="text-muted text-xs hover:underline"
                    >
                      Remove
                    </button>
                  ) : (
                    <button
                      type="button"
                      onClick={() => void handlePickReceipt()}
                      className="chip cursor-pointer text-xs font-medium"
                    >
                      Choose image
                    </button>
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
                        {Math.max(1, Math.round(receiptFile.size / 1024))} KB · Ready on save
                      </p>
                    </div>
                  </div>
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

              {/* Recurring Expense Toggle */}
              <div className="rounded-xl border border-[var(--surface-glass-border)] bg-[rgb(var(--color-bg-tertiary)/0.35)] p-3">
                <label className="flex cursor-pointer items-center justify-between gap-2">
                  <span className="text-primary flex items-center gap-2 text-sm font-medium">
                    <Repeat size={16} className="text-[rgb(var(--color-accent-text))]" />
                    Repeat bill
                  </span>
                  <span className="relative inline-flex items-center">
                    <input
                      type="checkbox"
                      checked={repeatEnabled && splitMethod !== 'itemized'}
                      disabled={splitMethod === 'itemized'}
                      onChange={(e) => setRepeatEnabled(e.target.checked)}
                      aria-label="Repeat bill"
                      className="peer sr-only"
                    />
                    <span
                      aria-hidden="true"
                      className="h-6 w-11 rounded-full bg-[rgb(var(--color-bg-tertiary))] transition-colors peer-checked:bg-[rgb(var(--color-accent))] peer-disabled:opacity-50"
                    />
                    <span
                      aria-hidden="true"
                      className="pointer-events-none absolute left-0.5 h-5 w-5 rounded-full bg-white shadow transition-transform peer-checked:translate-x-5"
                    />
                  </span>
                </label>
                {splitMethod === 'itemized' ? (
                  <p className="text-muted mt-2 text-[11px]">
                    Recurring schedules are not supported for itemized splits.
                  </p>
                ) : (
                  repeatEnabled && (
                    <div className="mt-3 space-y-2">
                      <div className="grid grid-cols-4 gap-1.5">
                        {RECURRING_FREQUENCIES.map((freq) => (
                          <button
                            key={freq.value}
                            type="button"
                            aria-pressed={repeatFrequency === freq.value}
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
                  )
                )}
              </div>
            </div>
          )}
        </div>

        {error && <ErrorMessage message={error} />}

        <div className="chrome-footer sticky bottom-0 z-20 -mx-4 border-t border-[var(--surface-glass-border)] px-4 pt-3.5 pb-[calc(1rem+env(safe-area-inset-bottom))]">
          <button
            type="button"
            onClick={() => void handleSave()}
            className="btn-primary w-full rounded-2xl"
            disabled={saving || contactsLoading || !!contactsError || !reconciled}
          >
            {saving ? <Spinner size={18} /> : null}
            Save expense
          </button>
        </div>

        {showQuickAddFriend && (
          <SheetDialog
            title="Add friend to split"
            onClose={() => setShowQuickAddFriend(false)}
          >
            <div className="space-y-4 p-5">
              <div className="flex items-start justify-between gap-2">
                <div>
                  <p className="text-xs font-medium tracking-[0.16em] text-[rgb(var(--color-accent-text))] uppercase">
                    Quick connect
                  </p>
                  <h2 className="text-primary mt-0.5 text-lg font-bold">Add friend</h2>
                </div>
                <button
                  type="button"
                  onClick={() => setShowQuickAddFriend(false)}
                  className="btn-ghost rounded-full p-1.5"
                  aria-label="Close add friend modal"
                >
                  <X size={18} aria-hidden="true" />
                </button>
              </div>

              <div className="relative">
                <Search
                  size={15}
                  className="text-muted pointer-events-none absolute top-1/2 left-3 -translate-y-1/2"
                  aria-hidden="true"
                />
                <input
                  type="search"
                  value={friendSearchQuery}
                  onChange={(e) => setFriendSearchQuery(e.target.value)}
                  placeholder="Name, @username, phone, or email…"
                  className="input pl-9 text-sm"
                  aria-label="Search friends to add"
                  autoComplete="off"
                />
              </div>

              {friendSearchError && <ErrorMessage message={friendSearchError} />}

              {friendSearching && (
                <div className="flex justify-center py-3">
                  <Spinner size={18} />
                </div>
              )}

              {friendSearchQuery.trim().length >= 2 && !friendSearching && (
                <div className="max-h-56 overflow-y-auto rounded-2xl border border-[rgb(var(--color-border))] bg-[rgb(var(--color-bg-tertiary)/0.4)]">
                  {friendSearchResults.length === 0 ? (
                    <div className="space-y-2.5 p-3.5 text-center">
                      <p className="text-muted text-xs">
                        No Fall Split profile matched &ldquo;{friendSearchQuery.trim()}&rdquo;
                      </p>
                      <button
                        type="button"
                        disabled={creatingQuickGuest}
                        onClick={() => void handleQuickAddGuestFromExpense(friendSearchQuery)}
                        className="btn-primary min-h-8 w-full rounded-xl text-xs"
                      >
                        <UserPlus size={14} aria-hidden="true" />
                        {creatingQuickGuest
                          ? 'Adding…'
                          : `Add "${friendSearchQuery.trim().slice(0, 22)}" & split now`}
                      </button>
                    </div>
                  ) : (
                    <>
                      <ul className="divide-y divide-[rgb(var(--color-border))]">
                        {friendSearchResults.map((prof) => {
                          const alreadyInList = availableProfiles.some((p) => p.id === prof.id);
                          const reqSent = sentRequestIds.has(prof.id);
                          return (
                            <li key={prof.id} className="fs-list-item">
                              <Avatar src={prof.avatar_url} name={prof.display_name} size={32} />
                              <div className="min-w-0 flex-1">
                                <p className="text-primary truncate text-sm font-medium">
                                  {prof.display_name}
                                </p>
                                <p className="text-muted truncate text-xs">@{prof.username}</p>
                              </div>
                              {alreadyInList ? (
                                <span className="chip text-xs text-[rgb(var(--color-positive))]">
                                  <Check size={12} aria-hidden="true" /> Added
                                </span>
                              ) : reqSent ? (
                                <span className="badge-neutral text-xs">Sent</span>
                              ) : (
                                <button
                                  type="button"
                                  disabled={sendingRequestId !== null}
                                  onClick={() => void handleQuickSendFriendRequest(prof.id)}
                                  className="btn-primary min-h-8 px-3 py-1 text-xs"
                                >
                                  {sendingRequestId === prof.id ? 'Sending…' : 'Add'}
                                </button>
                              )}
                            </li>
                          );
                        })}
                      </ul>
                      <div className="border-t border-[var(--surface-glass-border)] px-3 py-2 text-center">
                        <button
                          type="button"
                          disabled={creatingQuickGuest}
                          onClick={() => void handleQuickAddGuestFromExpense(friendSearchQuery)}
                          className="accent text-xs font-semibold hover:underline"
                        >
                          + Or add &ldquo;{friendSearchQuery.trim().slice(0, 20)}&rdquo; off-app
                        </button>
                      </div>
                    </>
                  )}
                </div>
              )}

              {friendSearchQuery.trim().length < 2 && suggestedFriends.length > 0 && (
                <div className="space-y-1.5">
                  <p className="section-title">In your groups</p>
                  <div className="max-h-36 divide-y divide-[var(--surface-glass-border)] overflow-y-auto rounded-2xl border border-[var(--surface-glass-border)] bg-[rgb(var(--color-bg-tertiary)/0.35)]">
                    {suggestedFriends.slice(0, 5).map((sug) => (
                      <div key={sug.id} className="flex items-center gap-2.5 px-3 py-2">
                        <Avatar src={sug.avatar_url} name={sug.display_name} size={28} />
                        <div className="min-w-0 flex-1">
                          <p className="text-primary truncate text-xs font-medium">
                            {sug.display_name}
                          </p>
                          <p className="text-muted truncate text-[11px]">
                            @{sug.username} · {sug.shared_groups_count} shared
                          </p>
                        </div>
                        {sentRequestIds.has(sug.id) ? (
                          <span className="badge-neutral text-[11px]">Sent</span>
                        ) : (
                          <button
                            type="button"
                            disabled={sendingRequestId !== null}
                            onClick={() => void handleQuickSendFriendRequest(sug.id)}
                            className="btn-secondary min-h-7 rounded-full px-2.5 py-1 text-[11px]"
                          >
                            + Add
                          </button>
                        )}
                      </div>
                    ))}
                  </div>
                </div>
              )}

              <div className="grid grid-cols-3 gap-2 border-t border-[rgb(var(--color-border))] pt-3">
                <button
                  type="button"
                  onClick={() => {
                    setShowQuickAddFriend(false);
                    setShowContactsSheet(true);
                  }}
                  className="btn-secondary min-h-9 gap-1 px-2 text-xs"
                >
                  <BookUser size={14} className="text-accent-label" aria-hidden="true" />
                  Contacts
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setShowQuickAddFriend(false);
                    setShowInlineInviteModal(true);
                  }}
                  className="btn-primary min-h-9 gap-1 px-2 text-xs"
                >
                  <Share2 size={14} aria-hidden="true" />
                  QR / Link
                </button>
                <button
                  type="button"
                  onClick={() => {
                    void loadContacts();
                    setShowQuickAddFriend(false);
                  }}
                  className="btn-secondary min-h-9 gap-1 px-2 text-xs"
                >
                  <RefreshCw size={14} aria-hidden="true" />
                  Refresh
                </button>
              </div>
            </div>
          </SheetDialog>
        )}

        {showInlineInviteModal && (
          <Suspense fallback={null}>
            <ShareInviteModal
              onScanToken={(tok) => {
                setShowInlineInviteModal(false);
                navigate(`/invite/${tok}`);
              }}
              onClose={() => {
                setShowInlineInviteModal(false);
                void loadContacts();
              }}
            />
          </Suspense>
        )}
        {showContactsSheet && (
          <Suspense fallback={null}>
            <ContactsImportSheet
              open={showContactsSheet}
              onClose={() => setShowContactsSheet(false)}
              existingFriendIds={new Set(availableProfiles.map((p) => p.id))}
              existingGuestNames={new Set(guestContacts.map((g) => g.display_name.toLowerCase()))}
              onGuestCreatedOrSelected={(g) => {
                addGuestAndInclude({
                  id: g.id,
                  owner_id: user?.id ?? '',
                  display_name: g.display_name,
                  contact_hint: g.contact_hint,
                  created_at: new Date().toISOString(),
                });
                setShowContactsSheet(false);
              }}
              onFriendUpdated={() => void loadContacts()}
            />
          </Suspense>
        )}
      </div>
    </div>
  );
}
