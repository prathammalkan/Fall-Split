import { Logo } from '../brand/Logo';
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
      className="bg-app fixed inset-0 z-50 flex items-center justify-center px-4 transition-opacity duration-300 motion-reduce:transition-none"
      role="status"
      aria-label="Fall Split - Developed by Pratham Malkan"
    >
      <div
        className="pointer-events-none absolute h-64 w-64 rounded-full bg-[rgb(var(--color-accent-bright)/0.14)] blur-3xl"
        aria-hidden="true"
      />
      <div className="relative flex flex-col items-center text-center">
        <Logo size={56} className="drop-shadow-lg" />
        <h1 className="logo-text mt-4 text-2xl font-black tracking-tight sm:text-3xl">
          Fall<span className="logo-accent"> Split</span>
        </h1>
        <p className="text-secondary mt-1.5 text-sm font-medium tracking-wide">
          Developed by Pratham Malkan
        </p>
        <div
          className="mt-7 h-1 w-28 overflow-hidden rounded-full bg-[rgb(var(--color-bg-tertiary))]"
          aria-hidden="true"
        >
          <div className="skeleton h-full w-full rounded-full bg-[rgb(var(--color-accent-bright)/0.55)]" />
        </div>
      </div>
    </div>
  );
}
