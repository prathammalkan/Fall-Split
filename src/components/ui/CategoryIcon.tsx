import {
  Compass,
  Car,
  Film,
  HeartPulse,
  Home,
  IndianRupee,
  Layers,
  Plane,
  ShoppingBag,
  Sparkles,
  UtensilsCrossed,
  Zap,
  type LucideIcon,
} from 'lucide-react';
import type { Group } from '../../types';

interface BadgeSpec {
  icon: LucideIcon;
  toneClass: string;
}

const CATEGORY_MAP: Record<string, BadgeSpec> = {
  'food & drink': {
    icon: UtensilsCrossed,
    toneClass: 'bg-orange-500/12 text-orange-500 dark:bg-orange-400/15 dark:text-orange-400',
  },
  food: {
    icon: UtensilsCrossed,
    toneClass: 'bg-orange-500/12 text-orange-500 dark:bg-orange-400/15 dark:text-orange-400',
  },
  transport: {
    icon: Car,
    toneClass: 'bg-sky-500/12 text-sky-600 dark:bg-sky-400/15 dark:text-sky-400',
  },
  accommodation: {
    icon: Home,
    toneClass: 'bg-indigo-500/12 text-indigo-600 dark:bg-indigo-400/15 dark:text-indigo-400',
  },
  entertainment: {
    icon: Film,
    toneClass: 'bg-purple-500/12 text-purple-600 dark:bg-purple-400/15 dark:text-purple-400',
  },
  shopping: {
    icon: ShoppingBag,
    toneClass: 'bg-pink-500/12 text-pink-600 dark:bg-pink-400/15 dark:text-pink-400',
  },
  utilities: {
    icon: Zap,
    toneClass: 'bg-amber-500/12 text-amber-600 dark:bg-amber-400/15 dark:text-amber-400',
  },
  healthcare: {
    icon: HeartPulse,
    toneClass: 'bg-rose-500/12 text-rose-600 dark:bg-rose-400/15 dark:text-rose-400',
  },
  travel: {
    icon: Plane,
    toneClass: 'bg-teal-500/12 text-teal-600 dark:bg-teal-400/15 dark:text-teal-400',
  },
};

const DEFAULT_EXPENSE_SPEC: BadgeSpec = {
  icon: IndianRupee,
  toneClass: 'bg-[rgb(var(--color-accent)/0.12)] text-[rgb(var(--color-accent-text))]',
};

const GROUP_TYPE_MAP: Record<Group['type'], BadgeSpec> = {
  trip: {
    icon: Compass,
    toneClass: 'bg-sky-500/12 text-sky-600 dark:bg-sky-400/15 dark:text-sky-400',
  },
  household: {
    icon: Home,
    toneClass: 'bg-emerald-500/12 text-emerald-600 dark:bg-emerald-400/15 dark:text-emerald-400',
  },
  event: {
    icon: Sparkles,
    toneClass: 'bg-purple-500/12 text-purple-600 dark:bg-purple-400/15 dark:text-purple-400',
  },
  custom: {
    icon: Layers,
    toneClass: 'bg-[rgb(var(--color-accent)/0.12)] text-[rgb(var(--color-accent-text))]',
  },
};

function getCategoryIconSpec(category?: string | null): BadgeSpec {
  const key = category?.trim().toLowerCase() ?? '';
  return CATEGORY_MAP[key] ?? DEFAULT_EXPENSE_SPEC;
}

function getGroupIconSpec(type: Group['type'] | string): BadgeSpec {
  return GROUP_TYPE_MAP[type as Group['type']] ?? GROUP_TYPE_MAP.custom;
}

export function CategoryBadge({
  category,
  size = 38,
}: {
  category?: string | null;
  size?: number;
}) {
  const spec = getCategoryIconSpec(category);
  const Icon = spec.icon;
  const iconSize = Math.max(15, Math.round(size * 0.44));
  return (
    <div
      className={`flex flex-shrink-0 items-center justify-center rounded-xl ${spec.toneClass}`}
      style={{ width: size, height: size }}
      aria-hidden="true"
    >
      <Icon size={iconSize} strokeWidth={2} />
    </div>
  );
}

export function GroupBadge({ type, size = 38 }: { type: Group['type'] | string; size?: number }) {
  const spec = getGroupIconSpec(type);
  const Icon = spec.icon;
  const iconSize = Math.max(15, Math.round(size * 0.45));
  return (
    <div
      className={`flex flex-shrink-0 items-center justify-center rounded-xl ${spec.toneClass}`}
      style={{ width: size, height: size }}
      aria-hidden="true"
    >
      <Icon size={iconSize} strokeWidth={2} />
    </div>
  );
}
