import { useState } from 'react';
import {
  Download,
  Share,
  PlusSquare,
  CheckCircle2,
  Smartphone,
  X,
  ChevronDown,
  ChevronUp,
} from 'lucide-react';
import { usePwaInstall } from '../../hooks/usePwaInstall';

interface PwaInstallCardProps {
  variant?: 'banner' | 'card';
}

function IosInstallSteps({ openInSafariHint = false }: { openInSafariHint?: boolean }) {
  return (
    <ol
      className="mt-2.5 space-y-2 rounded-xl border border-[rgb(var(--color-border))] bg-[rgb(var(--color-bg))] p-3 text-xs"
      aria-label="iOS installation steps"
    >
      <li className="flex items-center gap-2.5">
        <span className="flex h-6 w-6 flex-shrink-0 items-center justify-center rounded-full bg-[rgb(var(--color-accent)/0.12)] font-bold text-[rgb(var(--color-accent))]">
          1
        </span>
        <Share
          size={15}
          className="flex-shrink-0 text-[rgb(var(--color-accent))]"
          aria-hidden="true"
        />
        <span className="text-primary">
          {openInSafariHint ? (
            <>
              Open this page in <strong>Safari</strong> (or tap <strong>Share</strong>)
            </>
          ) : (
            <>
              Tap <strong>Share</strong> in Safari&apos;s toolbar
            </>
          )}
        </span>
      </li>
      <li className="flex items-center gap-2.5">
        <span className="flex h-6 w-6 flex-shrink-0 items-center justify-center rounded-full bg-[rgb(var(--color-accent)/0.12)] font-bold text-[rgb(var(--color-accent))]">
          2
        </span>
        <PlusSquare
          size={15}
          className="flex-shrink-0 text-[rgb(var(--color-accent))]"
          aria-hidden="true"
        />
        <span className="text-primary">
          Scroll down and tap <strong>Add to Home Screen</strong>
        </span>
      </li>
      <li className="flex items-center gap-2.5">
        <span className="flex h-6 w-6 flex-shrink-0 items-center justify-center rounded-full bg-[rgb(var(--color-positive)/0.12)] font-bold text-[rgb(var(--color-positive))]">
          3
        </span>
        <CheckCircle2
          size={15}
          className="flex-shrink-0 text-[rgb(var(--color-positive))]"
          aria-hidden="true"
        />
        <span className="text-primary">
          Tap <strong>Add</strong> for instant full-screen access
        </span>
      </li>
    </ol>
  );
}

/**
 * Prompts users to install Fall Split as a PWA (1-tap prompt on Chromium,
 * visual Share -> Add to Home Screen guide on iOS Safari, and installed badge on Profile).
 */
export function PwaInstallCard({ variant = 'banner' }: PwaInstallCardProps) {
  const {
    canInstall,
    isIosInstallable,
    isIosBrowserInstallHint,
    isInstalled,
    dismissed,
    promptInstall,
    dismiss,
  } = usePwaInstall();
  const showIosGuideSection = isIosInstallable || isIosBrowserInstallHint;
  const [showIosGuide, setShowIosGuide] = useState(variant === 'card');
  const [installing, setInstalling] = useState(false);

  const handleInstall = async () => {
    if (installing) return;
    setInstalling(true);
    try {
      await promptInstall();
    } finally {
      setInstalling(false);
    }
  };

  if (variant === 'banner') {
    if (isInstalled || dismissed || (!canInstall && !showIosGuideSection)) {
      return null;
    }

    return (
      <section
        className="card mb-4 border-[rgb(var(--color-accent)/0.3)] bg-[rgb(var(--color-accent)/0.06)] p-3.5"
        aria-label="Install Fall Split app"
      >
        <div className="flex items-start gap-3">
          <div className="flex h-10 w-10 flex-shrink-0 items-center justify-center rounded-xl bg-[rgb(var(--color-accent)/0.14)]">
            <Smartphone size={18} className="text-[rgb(var(--color-accent))]" aria-hidden="true" />
          </div>
          <div className="min-w-0 flex-1">
            <p className="text-primary text-sm font-semibold">Install Fall Split</p>
            <p className="text-secondary mt-0.5 text-xs">
              {canInstall
                ? 'Launch faster, split offline, and open straight from your home screen.'
                : isIosBrowserInstallHint
                  ? 'Open in Safari and tap Share → Add to Home Screen for full-screen iOS access & push alerts.'
                  : 'Tap Share → Add to Home Screen for instant full-screen access & push alerts.'}
            </p>
          </div>
          <button
            type="button"
            onClick={dismiss}
            className="btn-ghost -mt-1 -mr-1 min-h-9 min-w-9 rounded-full p-1.5"
            aria-label="Dismiss install prompt"
          >
            <X size={16} aria-hidden="true" />
          </button>
        </div>

        <div className="mt-3 flex flex-wrap items-center gap-2">
          {canInstall ? (
            <button
              type="button"
              onClick={() => void handleInstall()}
              disabled={installing}
              className="btn-primary min-h-9 px-3.5 py-1.5 text-xs"
            >
              <Download size={14} aria-hidden="true" />
              {installing ? 'Installing…' : 'Install app'}
            </button>
          ) : (
            <button
              type="button"
              onClick={() => setShowIosGuide((prev) => !prev)}
              aria-expanded={showIosGuide}
              className="btn-secondary min-h-9 px-3 py-1.5 text-xs"
            >
              <Share size={14} aria-hidden="true" />
              {showIosGuide ? 'Hide steps' : 'How to install'}
              {showIosGuide ? (
                <ChevronUp size={14} aria-hidden="true" />
              ) : (
                <ChevronDown size={14} aria-hidden="true" />
              )}
            </button>
          )}
        </div>

        {!canInstall && showIosGuideSection && showIosGuide && (
          <IosInstallSteps openInSafariHint={isIosBrowserInstallHint} />
        )}
      </section>
    );
  }

  // Profile card variant
  if (!isInstalled && !canInstall && !showIosGuideSection) {
    return null;
  }

  return (
    <div className="card mb-4">
      <div className="flex items-start justify-between gap-3">
        <div className="flex min-w-0 items-start gap-3">
          <div
            className={`flex h-10 w-10 flex-shrink-0 items-center justify-center rounded-xl ${
              isInstalled
                ? 'bg-[rgb(var(--color-positive)/0.12)]'
                : 'bg-[rgb(var(--color-accent)/0.12)]'
            }`}
          >
            <Smartphone
              size={18}
              className={
                isInstalled
                  ? 'text-[rgb(var(--color-positive))]'
                  : 'text-[rgb(var(--color-accent))]'
              }
              aria-hidden="true"
            />
          </div>
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <p className="text-primary text-sm font-medium">App installation</p>
              {isInstalled && (
                <span className="badge-positive text-[11px]">
                  <CheckCircle2 size={12} aria-hidden="true" />
                  Installed on device
                </span>
              )}
            </div>
            <p className="text-muted mt-0.5 text-xs">
              {isInstalled
                ? 'Fall Split is running as an installed app with offline support.'
                : canInstall
                  ? 'Install on your device for instant launch and offline expense capture.'
                  : isIosBrowserInstallHint
                    ? 'Open in Safari and tap Share → Add to Home Screen to install on iOS.'
                    : 'Tap Share → Add to Home Screen in Safari to install.'}
            </p>
          </div>
        </div>
      </div>

      {!isInstalled && canInstall && (
        <button
          type="button"
          onClick={() => void handleInstall()}
          disabled={installing}
          className="btn-primary mt-3 w-full text-sm"
        >
          <Download size={16} aria-hidden="true" />
          {installing ? 'Installing…' : 'Install app'}
        </button>
      )}

      {!isInstalled && !canInstall && showIosGuideSection && (
        <IosInstallSteps openInSafariHint={isIosBrowserInstallHint} />
      )}
    </div>
  );
}
