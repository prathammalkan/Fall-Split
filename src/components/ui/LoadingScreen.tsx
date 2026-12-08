import { LogoFull } from '../brand/Logo';
import { Spinner } from './Spinner';

interface LoadingScreenProps {
  variant?: 'intro' | 'inline';
}

export function LoadingScreen({ variant = 'intro' }: LoadingScreenProps) {
  if (variant === 'inline') {
    return (
      <div
        className="flex min-h-[50vh] items-center justify-center p-8"
        role="status"
        aria-label="Loading view"
      >
        <Spinner size={28} />
      </div>
    );
  }

  return (
    <div
      className="bg-app fixed inset-0 z-50 flex flex-col items-center justify-center gap-4 px-4"
      role="status"
      aria-label="Loading Fall Split"
    >
      <LogoFull />
      <Spinner size={22} />
      <p className="text-muted text-[11px] font-medium tracking-wide">
        Developed by Pratham Malkan
      </p>
    </div>
  );
}
