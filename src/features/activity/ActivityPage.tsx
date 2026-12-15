import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { ArrowDownLeft, ArrowUpRight, Download, Search, Sparkles } from 'lucide-react';
import { useAuth } from '../auth/AuthContext';
import { PageHeader } from '../../app/PageHeader';
import { ROUTES } from '../../app/routes';
import { CategoryBadge } from '../../components/ui/CategoryIcon';
import { EmptyState } from '../../components/ui/EmptyState';
import { ErrorMessage } from '../../components/ui/ErrorMessage';
import { Spinner } from '../../components/ui/Spinner';
import { buildCsvDocument } from '../../lib/csv';
import { formatDate, getLocalDateKey } from '../../lib/date';
import { formatINR } from '../../lib/formatINR';
import { CacheKey, STALE_TTL_MS, readCache, writeCache } from '../../lib/pageCache';
import {
  getCachedOfflineMutations,
  type QueuedCreateExpensePayload,
  type QueuedSettlementPayload,
} from '../../lib/offlineSyncQueue';
import { exportCsvDocument } from '../../lib/platform';
import { supabase } from '../../lib/supabase';

interface ActivityItem {
  id: string;
  type: 'expense' | 'settlement';
  title: string;
  amountPaise: number;
  date: string;
  isPositive: boolean;
  category: string | null;
  link: string;
}

interface ExpenseJoinRow {
  expense_id: string;
  expenses: {
    id: string;
    title: string;
    amount_paise: number;
    expense_date: string;
    status: string;
    category: string | null;
  } | null;
}

interface SettlementRow {
  id: string;
  payer_id: string;
  recipient_id: string;
  amount_paise: number;
  created_at: string;
}

const PAGE_SIZE = 30;

function toTimestampMs(value: string): number {
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? 0 : ms;
}

/**
 * Clean chronological activity feed for confirmed expenses and instant settlements.
 */
export function ActivityPage() {
  const { user } = useAuth();
  const [items, setItems] = useState<ActivityItem[]>([]);
  const [filter, setFilter] = useState<'all' | 'expense' | 'settlement'>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [limit, setLimit] = useState(PAGE_SIZE);
  const [hasMore, setHasMore] = useState(false);

  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(
    async (forceNetwork = false, targetLimit = PAGE_SIZE) => {
      if (!user) return;

      const cached = readCache<ActivityItem[]>(user.id, CacheKey.activityFeed, STALE_TTL_MS);
      if (cached.data !== null && targetLimit === PAGE_SIZE) {
        setItems(cached.data);
        setLoading(false);
        if (
          (!cached.isStale && !forceNetwork) ||
          (typeof navigator !== 'undefined' && navigator.onLine === false)
        ) {
          return;
        }
        setRefreshing(true);
      } else if (targetLimit === PAGE_SIZE) {
        setLoading(true);
      }
      setError(null);

      try {
        const [paidRes, shareRes, settlementsRes] = await Promise.all([
          supabase
            .from('expense_payers')
            .select(
              'expense_id, expenses!inner(id, title, amount_paise, expense_date, status, category)'
            )
            .eq('user_id', user.id)
            .in('expenses.status', ['active', 'confirmed'])
            .is('expenses.deleted_at', null)
            .limit(targetLimit),
          supabase
            .from('expense_shares')
            .select(
              'expense_id, expenses!inner(id, title, amount_paise, expense_date, status, category)'
            )
            .eq('user_id', user.id)
            .in('expenses.status', ['active', 'confirmed'])
            .is('expenses.deleted_at', null)
            .limit(targetLimit),
          supabase
            .from('settlements')
            .select('id, payer_id, recipient_id, amount_paise, created_at')
            .or(`payer_id.eq.${user.id},recipient_id.eq.${user.id}`)
            .eq('status', 'confirmed')
            .order('created_at', { ascending: false })
            .limit(targetLimit),
        ]);

        if (paidRes.error || shareRes.error || settlementsRes.error) {
          throw paidRes.error ?? shareRes.error ?? settlementsRes.error;
        }

        const paidRows = (paidRes.data ?? []) as unknown as ExpenseJoinRow[];
        const shareRows = (shareRes.data ?? []) as unknown as ExpenseJoinRow[];
        const settlementRows = (settlementsRes.data ?? []) as unknown as SettlementRow[];

        const paidIds = new Set(paidRows.map((r) => r.expense_id));
        const seenExpenses = new Set<string>();
        const nextItems: ActivityItem[] = [];

        for (const row of [...paidRows, ...shareRows]) {
          const exp = row.expenses;
          if (!exp || seenExpenses.has(exp.id)) continue;
          seenExpenses.add(exp.id);
          nextItems.push({
            id: exp.id,
            type: 'expense',
            title: exp.title,
            amountPaise: Number(exp.amount_paise),
            date: exp.expense_date,
            isPositive: paidIds.has(exp.id),
            category: exp.category ?? null,
            link: ROUTES.expenseDetail(exp.id),
          });
        }

        const counterpartyIds = Array.from(
          new Set(
            settlementRows
              .map((s) => (s.payer_id === user.id ? s.recipient_id : s.payer_id))
              .filter(Boolean)
          )
        );
        const nameMap = new Map<string, string>();
        if (counterpartyIds.length > 0) {
          const { data: profs } = await supabase
            .from('discoverable_profiles')
            .select('id, display_name')
            .in('id', counterpartyIds);
          for (const p of (profs ?? []) as Array<{ id: string; display_name: string }>) {
            nameMap.set(p.id, p.display_name);
          }
        }

        for (const s of settlementRows) {
          const isPayer = s.payer_id === user.id;
          const otherId = isPayer ? s.recipient_id : s.payer_id;
          const otherName = nameMap.get(otherId);
          nextItems.push({
            id: s.id,
            type: 'settlement',
            title: otherName
              ? isPayer
                ? `You paid ${otherName}`
                : `${otherName} paid you`
              : isPayer
                ? 'Payment sent'
                : 'Payment received',
            amountPaise: Number(s.amount_paise),
            date: s.created_at,
            isPositive: !isPayer,
            category: null,
            link: ROUTES.friendDetail(otherId),
          });
        }

        setHasMore(
          paidRows.length >= targetLimit ||
            shareRows.length >= targetLimit ||
            settlementRows.length >= targetLimit
        );

        nextItems.sort((a, b) => toTimestampMs(b.date) - toTimestampMs(a.date));
        setItems(nextItems);

        if (targetLimit === PAGE_SIZE) {
          writeCache(user.id, CacheKey.activityFeed, nextItems);
        }
      } catch {
        if (cached.data === null) {
          setError('Could not load activity. Check your connection and try again.');
        }
      } finally {
        setLoading(false);
        setRefreshing(false);
        setLoadingMore(false);
      }
    },
    [user]
  );

  useEffect(() => {
    void load();
  }, [load]);

  const [queueEpoch, setQueueEpoch] = useState(0);
  useEffect(() => {
    const bump = () => setQueueEpoch((n) => n + 1);
    const onLedger = () => void load(true);
    window.addEventListener('fs:offline-queue-changed', bump);
    window.addEventListener('fs:ledger-updated', onLedger);
    return () => {
      window.removeEventListener('fs:offline-queue-changed', bump);
      window.removeEventListener('fs:ledger-updated', onLedger);
    };
  }, [load]);

  const visibleItems = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    const mutations = user?.id ? getCachedOfflineMutations(user.id) : [];
    const deletedIds = new Set(
      mutations
        .filter((m) => m.kind === 'delete_expense' && m.status !== 'failed')
        .map((m) => (m.payload as { p_expense_id: string }).p_expense_id)
    );
    const pendingItems: ActivityItem[] = [];
    for (const m of mutations) {
      if (m.status === 'failed') continue;
      if (m.kind === 'create_expense') {
        const p = m.payload as QueuedCreateExpensePayload;
        const paidByMe = p.p_payers.some((payer) => payer.userId === user?.id);
        pendingItems.push({
          id: m.id,
          type: 'expense',
          title: `${p.p_expense.title} (Queued)`,
          amountPaise: p.p_expense.amount_paise,
          date: p.p_expense.expense_date,
          isPositive: paidByMe,
          category: p.p_expense.category,
          link: ROUTES.expenseDetail(m.id),
        });
      } else if (m.kind === 'record_settlement') {
        const p = m.payload as QueuedSettlementPayload;
        const friendName = typeof m.meta?.friendName === 'string' ? m.meta.friendName : undefined;
        const isPayer = p.p_direction === 'paid';
        pendingItems.push({
          id: m.id,
          type: 'settlement',
          title: friendName
            ? isPayer
              ? `You paid ${friendName} (Queued)`
              : `${friendName} paid you (Queued)`
            : isPayer
              ? 'Payment sent (Queued)'
              : 'Payment received (Queued)',
          amountPaise: p.p_amount_paise,
          date: new Date(m.createdAt).toISOString(),
          isPositive: !isPayer,
          category: null,
          link: ROUTES.friendDetail(p.p_other_user_id),
        });
      }
    }

    const merged = [...pendingItems, ...items.filter((item) => !deletedIds.has(item.id))];
    return merged.filter((item) => {
      if (filter !== 'all' && item.type !== filter) return false;
      if (q && !item.title.toLowerCase().includes(q)) return false;
      return true;
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filter, items, queueEpoch, searchQuery, user?.id]);

  const handleExportCsv = () => {
    const csv = buildCsvDocument(
      ['Date', 'Type', 'Title', 'Amount (INR)', 'Direction'],
      visibleItems.map((item) => [
        item.date.slice(0, 10),
        item.type,
        item.title,
        (item.amountPaise / 100).toFixed(2),
        item.isPositive ? 'In / Paid' : 'Share / Sent',
      ])
    );
    void exportCsvDocument(`fall-split-activity-${getLocalDateKey()}.csv`, csv);
  };

  return (
    <div>
      <PageHeader
        title="Activity"
        subtitle={refreshing ? 'Refreshing…' : undefined}
        back={ROUTES.home}
        actions={
          visibleItems.length > 0 ? (
            <button
              type="button"
              onClick={handleExportCsv}
              className="btn-ghost min-h-9 rounded-full px-2.5 text-xs font-medium"
              aria-label="Export activity CSV"
            >
              <Download size={15} aria-hidden="true" />
              CSV
            </button>
          ) : undefined
        }
      />

      <div className="page-content space-y-4 pt-4">
        <div className="segmented grid-cols-3" role="tablist" aria-label="Filter activity items">
          {(['all', 'expense', 'settlement'] as const).map((tabId) => (
            <button
              key={tabId}
              type="button"
              role="tab"
              aria-selected={filter === tabId}
              onClick={() => setFilter(tabId)}
              className={`segmented-item text-xs ${
                filter === tabId ? 'segmented-item-active' : 'text-secondary'
              }`}
            >
              {tabId === 'all' ? 'All' : tabId === 'expense' ? 'Expenses' : 'Settlements'}
            </button>
          ))}
        </div>

        {items.length >= 4 && (
          <div className="relative">
            <Search
              size={15}
              className="text-muted pointer-events-none absolute top-1/2 left-3.5 -translate-y-1/2"
              aria-hidden="true"
            />
            <input
              type="search"
              value={searchQuery}
              onChange={(event) => setSearchQuery(event.target.value)}
              placeholder="Search activity…"
              aria-label="Search activity"
              className="input py-2 pl-9 text-sm"
            />
          </div>
        )}

        {loading ? (
          <div className="flex justify-center py-14">
            <Spinner size={28} />
          </div>
        ) : error ? (
          <ErrorMessage message={error} retry={() => void load(true, limit)} />
        ) : visibleItems.length === 0 ? (
          <EmptyState
            icon={Sparkles}
            title="No activity yet"
            description="Your shared expenses and settlements will appear here chronologically."
          />
        ) : (
          <div className="card-grouped divide-y divide-[rgb(var(--color-border)/0.7)]">
            {visibleItems.map((item) => (
              <Link key={`${item.type}-${item.id}`} to={item.link} className="list-row">
                {item.type === 'expense' ? (
                  <CategoryBadge category={item.category} size={38} />
                ) : (
                  <div
                    className={`flex h-9 w-9 flex-shrink-0 items-center justify-center rounded-xl ${
                      item.isPositive
                        ? 'bg-[rgb(var(--color-positive)/0.14)] text-[rgb(var(--color-positive))]'
                        : 'bg-[rgb(var(--color-negative)/0.14)] text-[rgb(var(--color-negative))]'
                    }`}
                  >
                    {item.isPositive ? (
                      <ArrowDownLeft size={16} aria-hidden="true" />
                    ) : (
                      <ArrowUpRight size={16} aria-hidden="true" />
                    )}
                  </div>
                )}

                <div className="min-w-0 flex-1">
                  <p className="text-primary truncate text-sm font-medium">{item.title}</p>
                  <p className="text-muted text-xs">{formatDate(item.date)}</p>
                </div>

                <p
                  className={`text-sm font-semibold tabular-nums ${
                    item.isPositive ? 'text-positive' : 'text-primary'
                  }`}
                >
                  {formatINR(item.amountPaise)}
                </p>
              </Link>
            ))}
          </div>
        )}

        {hasMore && (
          <button
            type="button"
            onClick={() => {
              const next = limit + PAGE_SIZE;
              setLimit(next);
              setLoadingMore(true);
              void load(true, next);
            }}
            disabled={loadingMore}
            className="btn-secondary w-full text-xs"
          >
            {loadingMore ? <Spinner size={14} /> : 'Load older activity'}
          </button>
        )}
      </div>
    </div>
  );
}
