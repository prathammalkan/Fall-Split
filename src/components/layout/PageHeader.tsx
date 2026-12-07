import { useNavigate } from 'react-router-dom';
import { ChevronLeft } from 'lucide-react';
import type { ReactNode } from 'react';

interface PageHeaderProps {
  title: string;
  subtitle?: string;
  back?: boolean | string | (() => void); // true = go back, string = specific path, fn = custom handler
  actions?: ReactNode;
}

export function PageHeader({ title, subtitle, back, actions }: PageHeaderProps) {
  const navigate = useNavigate();

  const handleBack = () => {
    if (typeof back === 'function') {
      back();
    } else if (typeof back === 'string') {
      navigate(back);
    } else if (typeof window !== 'undefined' && window.history.length > 1) {
      navigate(-1);
    } else {
      navigate('/', { replace: true });
    }
  };

  return (
    <header className="chrome-bar sticky top-[env(safe-area-inset-top)] z-30 border-b border-[var(--surface-glass-border)]">
      <div className="flex min-h-[54px] items-center gap-2.5 px-4 py-2.5">
        {back && (
          <button
            type="button"
            onClick={handleBack}
            className="btn-ghost -ml-2 h-9 min-h-9 w-9 min-w-9 rounded-full p-0"
            aria-label="Go back"
          >
            <ChevronLeft size={22} strokeWidth={2.2} aria-hidden="true" />
          </button>
        )}
        <div className="min-w-0 flex-1">
          <h1 className="text-primary truncate text-[18px] font-bold tracking-[-0.02em]">
            {title}
          </h1>
          {subtitle && <p className="text-muted truncate text-[11px]">{subtitle}</p>}
        </div>
        {actions && <div className="flex items-center gap-1.5">{actions}</div>}
      </div>
    </header>
  );
}
