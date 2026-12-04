import { useMemo, useState } from 'react';
import { formatINR, formatINRCompact } from '../../lib/formatINR';

export interface SpendingInsightItem {
  id: string;
  type: 'expense' | 'settlement';
  title: string;
  amountPaise: number;
  date: string;
  category?: string | null;
}

export interface SpendingInsightsProps {
  items: SpendingInsightItem[];
  now?: Date;
}

interface MonthBucket {
  key: string;
  shortLabel: string;
  fullLabel: string;
  totalPaise: number;
}

interface CategoryBreakdown {
  name: string;
  totalPaise: number;
  percent: number;
}

const MONTH_SHORT_NAMES = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
] as const;

const CHART_WIDTH = 360;
const CHART_HEIGHT = 152;
const BAR_AREA_TOP = 24;
const BAR_AREA_BOTTOM = 114;
const BAR_MAX_HEIGHT = BAR_AREA_BOTTOM - BAR_AREA_TOP;
const SLOT_WIDTH = CHART_WIDTH / 6;
const BAR_WIDTH = 32;
const MAX_TOP_CATEGORIES = 5;

function parseYearMonth(dateStr: string): { year: number; month: number } | null {
  if (typeof dateStr !== 'string' || dateStr.trim() === '') return null;
  const isoMatch = dateStr.trim().match(/^(\d{4})-(\d{2})/);
  if (isoMatch) {
    const year = Number(isoMatch[1]);
    const month = Number(isoMatch[2]);
    if (Number.isInteger(year) && Number.isInteger(month) && month >= 1 && month <= 12) {
      return { year, month };
    }
  }
  const parsed = new Date(dateStr);
  if (Number.isNaN(parsed.getTime())) return null;
  return {
    year: parsed.getFullYear(),
    month: parsed.getMonth() + 1,
  };
}

function toMonthIndex(ym: { year: number; month: number }): number {
  return ym.year * 12 + (ym.month - 1);
}

function fromMonthIndex(index: number): { year: number; month: number } {
  const year = Math.floor(index / 12);
  const month = (index % 12) + 1;
  return { year, month };
}

function formatMonthKey(ym: { year: number; month: number }): string {
  return `${ym.year}-${String(ym.month).padStart(2, '0')}`;
}

export function SpendingInsights({ items, now }: SpendingInsightsProps) {
  const [defaultNow] = useState(() => new Date());
  const analytics = useMemo(() => {
    const expenses = items.filter(
      (item) =>
        item.type === 'expense' && Number.isSafeInteger(item.amountPaise) && item.amountPaise > 0
    );

    if (expenses.length === 0) {
      return null;
    }

    let totalSpendPaise = 0;
    const spendByMonthIndex = new Map<number, number>();
    const spendByCategory = new Map<string, number>();
    let maxExpenseMonthIndex: number | null = null;

    for (const expense of expenses) {
      totalSpendPaise += expense.amountPaise;

      const ym = parseYearMonth(expense.date);
      if (ym) {
        const monthIdx = toMonthIndex(ym);
        spendByMonthIndex.set(
          monthIdx,
          (spendByMonthIndex.get(monthIdx) ?? 0) + expense.amountPaise
        );
        if (maxExpenseMonthIndex === null || monthIdx > maxExpenseMonthIndex) {
          maxExpenseMonthIndex = monthIdx;
        }
      }

      const categoryName = expense.category?.trim() || 'Uncategorized';
      spendByCategory.set(
        categoryName,
        (spendByCategory.get(categoryName) ?? 0) + expense.amountPaise
      );
    }

    const referenceDate = now ?? defaultNow;
    const currentMonthIndex = toMonthIndex({
      year: referenceDate.getFullYear(),
      month: referenceDate.getMonth() + 1,
    });

    // Anchor 6-month window to current month when expenses fall within it,
    // otherwise anchor to the latest expense month so historical datasets remain visible.
    let endMonthIndex = currentMonthIndex;
    if (maxExpenseMonthIndex !== null) {
      const hasExpenseInCurrentWindow = Array.from(spendByMonthIndex.keys()).some(
        (idx) => idx >= currentMonthIndex - 5 && idx <= currentMonthIndex
      );
      if (maxExpenseMonthIndex > currentMonthIndex || !hasExpenseInCurrentWindow) {
        endMonthIndex = maxExpenseMonthIndex;
      }
    }

    const months: MonthBucket[] = [];
    for (let offset = 5; offset >= 0; offset--) {
      const idx = endMonthIndex - offset;
      const ym = fromMonthIndex(idx);
      const shortName = MONTH_SHORT_NAMES[ym.month - 1] ?? 'Jan';
      months.push({
        key: formatMonthKey(ym),
        shortLabel: shortName,
        fullLabel: `${shortName} ${ym.year}`,
        totalPaise: spendByMonthIndex.get(idx) ?? 0,
      });
    }

    const maxMonthPaise = months.reduce((max, m) => Math.max(max, m.totalPaise), 0);

    const categories: CategoryBreakdown[] = Array.from(spendByCategory.entries())
      .map(([name, amount]) => ({
        name,
        totalPaise: amount,
        percent: totalSpendPaise > 0 ? Math.round((amount / totalSpendPaise) * 100) : 0,
      }))
      .sort((a, b) => b.totalPaise - a.totalPaise || a.name.localeCompare(b.name))
      .slice(0, MAX_TOP_CATEGORIES);

    return {
      totalSpendPaise,
      months,
      maxMonthPaise,
      categories,
    };
  }, [items, now, defaultNow]);

  if (!analytics) {
    return (
      <section className="card" aria-label="Spending insights">
        <h2 className="text-primary text-sm font-semibold">Spending insights</h2>
        <p className="text-secondary mt-2 text-xs">
          No expenses yet. Add your first expense to see monthly spending trends and category
          breakdowns.
        </p>
      </section>
    );
  }

  return (
    <section className="card space-y-5" aria-label="Spending insights">
      <div className="flex items-baseline justify-between gap-2">
        <div>
          <h2 className="text-primary text-sm font-semibold">Spending insights</h2>
          <p className="text-muted text-xs">Last 6 months</p>
        </div>
        <p className="text-primary text-sm font-semibold tabular-nums">
          {formatINR(analytics.totalSpendPaise)}
        </p>
      </div>

      <div>
        <h3 className="text-secondary mb-2 text-xs font-medium">Monthly spend</h3>
        <svg
          viewBox={`0 0 ${CHART_WIDTH} ${CHART_HEIGHT}`}
          className="h-auto w-full overflow-visible"
          role="img"
          aria-label="6-month monthly spend bar chart"
        >
          <line
            x1={0}
            y1={BAR_AREA_BOTTOM}
            x2={CHART_WIDTH}
            y2={BAR_AREA_BOTTOM}
            stroke="rgb(var(--color-border))"
            strokeWidth={1}
          />
          {analytics.months.map((bucket, index) => {
            const x = index * SLOT_WIDTH + (SLOT_WIDTH - BAR_WIDTH) / 2;
            const barHeight =
              analytics.maxMonthPaise > 0 && bucket.totalPaise > 0
                ? Math.max(
                    6,
                    Math.round((bucket.totalPaise / analytics.maxMonthPaise) * BAR_MAX_HEIGHT)
                  )
                : 2;
            const barY = BAR_AREA_BOTTOM - barHeight;
            const barLabel = `${bucket.fullLabel}: ${formatINR(bucket.totalPaise)}`;

            return (
              <g key={bucket.key}>
                <rect
                  x={x}
                  y={barY}
                  width={BAR_WIDTH}
                  height={barHeight}
                  rx={4}
                  fill={
                    bucket.totalPaise > 0 ? 'rgb(var(--color-accent))' : 'rgb(var(--color-border))'
                  }
                  aria-label={barLabel}
                >
                  <title>{barLabel}</title>
                </rect>
                {bucket.totalPaise > 0 && (
                  <text
                    x={x + BAR_WIDTH / 2}
                    y={barY - 6}
                    textAnchor="middle"
                    className="fill-[rgb(var(--color-text-secondary))] text-[10px] font-medium tabular-nums"
                  >
                    {formatINRCompact(bucket.totalPaise)}
                  </text>
                )}
                <text
                  x={x + BAR_WIDTH / 2}
                  y={BAR_AREA_BOTTOM + 20}
                  textAnchor="middle"
                  className="fill-[rgb(var(--color-text-secondary))] text-[11px]"
                >
                  {bucket.shortLabel}
                </text>
              </g>
            );
          })}
        </svg>
      </div>

      <div className="space-y-2.5">
        <h3 className="text-secondary text-xs font-medium">Top categories</h3>
        <ul className="space-y-2.5">
          {analytics.categories.map((cat) => (
            <li key={cat.name} className="space-y-1">
              <div className="flex items-center justify-between gap-2 text-xs">
                <span className="text-primary truncate font-medium">{cat.name}</span>
                <span className="text-secondary flex-shrink-0 tabular-nums">
                  {formatINR(cat.totalPaise)} ({cat.percent}%)
                </span>
              </div>
              <div className="h-2 w-full overflow-hidden rounded-full bg-[rgb(var(--color-bg-tertiary))]">
                <div
                  role="progressbar"
                  aria-valuenow={cat.percent}
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-label={`${cat.name}: ${formatINR(cat.totalPaise)} (${cat.percent}%)`}
                  className="h-full rounded-full bg-[rgb(var(--color-accent))] transition-all duration-300"
                  style={{ width: `${Math.max(cat.percent, 2)}%` }}
                />
              </div>
            </li>
          ))}
        </ul>
      </div>
    </section>
  );
}
