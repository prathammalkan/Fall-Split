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
    <div className="card flex flex-col items-center justify-center gap-4 px-6 py-12 text-center">
      <div className="flex h-16 w-16 items-center justify-center rounded-2xl bg-[rgb(var(--color-accent)/0.1)] ring-1 ring-[rgb(var(--color-accent)/0.2)]">
        <Icon size={28} className="text-[rgb(var(--color-accent-text))]" strokeWidth={1.65} />
      </div>
      <div>
        <h3 className="text-primary text-base font-semibold">{title}</h3>
        {description && (
          <p className="text-muted mt-1 max-w-xs text-sm leading-relaxed">{description}</p>
        )}
      </div>
      {action && <div>{action}</div>}
    </div>
  );
}
