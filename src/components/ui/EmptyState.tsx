import type { LucideIcon } from 'lucide-react';
import type { ReactNode } from 'react';

interface EmptyStateProps {
  icon: LucideIcon;
  title: string;
  description?: string;
  action?: ReactNode;
}

export function EmptyState({ icon: Icon, title, description, action }: EmptyStateProps) {
  return (
    <div className="card flex flex-col items-center justify-center gap-3.5 px-6 py-10 text-center">
      <div className="flex h-14 w-14 items-center justify-center rounded-full bg-[rgb(var(--color-accent)/0.12)] text-[rgb(var(--color-accent-text))]">
        <Icon size={24} strokeWidth={1.8} />
      </div>
      <div className="space-y-1">
        <h3 className="text-primary text-[15px] font-semibold tracking-tight">{title}</h3>
        {description && (
          <p className="text-muted mx-auto max-w-[260px] text-[13px] leading-relaxed">
            {description}
          </p>
        )}
      </div>
      {action && <div className="pt-1">{action}</div>}
    </div>
  );
}
