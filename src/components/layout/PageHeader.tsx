import { useNavigate } from 'react-router-dom';
import { ArrowLeft } from 'lucide-react';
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
    <header
      className="sticky top-[env(safe-area-inset-top)] z-30 border-b backdrop-blur-md"
      style={{
        background: 'var(--surface-glass-elevated)',
        borderColor: 'var(--surface-glass-edge)',
      }}
    >
      <div className="flex items-center gap-3 px-4 py-3">
        {back && (
          <button
            type="button"
            onClick={handleBack}
            className="btn-ghost -ml-1.5 min-h-10 min-w-10 rounded-full p-2"
            aria-label="Go back"
          >
            <ArrowLeft size={20} aria-hidden="true" />
          </button>
        )}
        <div className="min-w-0 flex-1">
          <h1 className="text-primary truncate text-[17px] font-bold tracking-tight">{title}</h1>
          {subtitle && <p className="text-muted truncate text-xs">{subtitle}</p>}
        </div>
        {actions && <div className="flex items-center gap-1.5">{actions}</div>}
      </div>
    </header>
  );
}
