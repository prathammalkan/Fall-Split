import { AlertCircle } from 'lucide-react';

interface ErrorMessageProps {
  message: string;
  retry?: () => void;
  retryDisabled?: boolean;
}

export function ErrorMessage({ message, retry, retryDisabled = false }: ErrorMessageProps) {
  return (
    <div
      role="alert"
      className="flex items-start gap-3 rounded-2xl border border-[rgb(var(--color-negative)/0.25)] bg-[rgb(var(--color-negative)/0.08)] p-4 shadow-xs"
    >
      <AlertCircle size={18} className="mt-0.5 flex-shrink-0 text-[rgb(var(--color-negative))]" />
      <div className="min-w-0 flex-1">
        <p className="text-sm font-medium text-[rgb(var(--color-negative))]">{message}</p>
        {retry && (
          <button
            type="button"
            onClick={retry}
            disabled={retryDisabled}
            className="mt-2 inline-flex items-center rounded-lg bg-[rgb(var(--color-negative)/0.12)] px-3 py-1 text-xs font-semibold text-[rgb(var(--color-negative))] transition-colors hover:bg-[rgb(var(--color-negative)/0.2)] disabled:opacity-50"
          >
            Try again
          </button>
        )}
      </div>
    </div>
  );
}
