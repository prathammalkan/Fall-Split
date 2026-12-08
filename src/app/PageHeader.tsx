import type { ReactNode } from 'react';
import { useNavigate } from 'react-router-dom';
import { ChevronLeft } from 'lucide-react';
import { ROUTES } from './routes';

interface PageHeaderProps {
  title: string;
  subtitle?: string;
  back?: boolean | string | (() => void);
  actions?: ReactNode;
}

export function PageHeader({ title, subtitle, back, actions }: PageHeaderProps) {
  const navigate = useNavigate();

  const handleBack = () => {
    if (typeof back === 'function') {
      back();
    } else if (typeof back === 'string') {
      navigate(back);
    } else if (typeof window !== 'undefined') {
      const historyIdx = (window.history.state as { idx?: number } | null)?.idx;
      const canGoBackInSpa =
        typeof historyIdx === 'number' ? historyIdx > 0 : window.history.length > 1;
      if (canGoBackInSpa) {
        navigate(-1);
      } else {
        navigate(ROUTES.home, { replace: true });
      }
    } else {
      navigate(ROUTES.home, { replace: true });
    }
  };

  return (
    <header className="page-header">
      <div className="flex min-h-[52px] items-center gap-2.5 px-4 py-2">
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
        {actions && <div className="flex items-center gap-1">{actions}</div>}
      </div>
    </header>
  );
}
