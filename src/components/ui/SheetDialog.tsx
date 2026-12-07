import { useEffect, useRef, type ReactNode } from 'react';

interface SheetDialogProps {
  title: string;
  onClose: () => void;
  children: ReactNode;
  role?: 'dialog' | 'alertdialog';
}

export function SheetDialog({ title, onClose, children, role = 'dialog' }: SheetDialogProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const onCloseRef = useRef(onClose);

  useEffect(() => {
    onCloseRef.current = onClose;
  });

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;

    const previousFocused =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';

    if (typeof dialog.showModal === 'function') {
      dialog.showModal();
      dialog.focus({ preventScroll: true });
    } else {
      // Keep the content usable in DOM test environments without <dialog> APIs.
      dialog.setAttribute('open', '');
      dialog.focus({ preventScroll: true });
    }

    const handleFallbackKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && typeof dialog.showModal !== 'function') {
        event.preventDefault();
        onCloseRef.current();
      }
    };
    window.addEventListener('keydown', handleFallbackKeyDown);

    return () => {
      window.removeEventListener('keydown', handleFallbackKeyDown);
      document.body.style.overflow = prevOverflow;
      if (dialog.open && typeof dialog.close === 'function') dialog.close();
      if (
        previousFocused &&
        typeof previousFocused.focus === 'function' &&
        previousFocused.isConnected
      ) {
        previousFocused.focus({ preventScroll: true });
      }
    };
  }, []);

  return (
    <dialog
      ref={dialogRef}
      role={role}
      tabIndex={-1}
      aria-label={title}
      className="sheet-dialog-surface fixed inset-x-0 top-auto bottom-0 m-0 mt-auto max-h-[85dvh] w-full max-w-2xl overflow-y-auto rounded-t-3xl border border-[var(--surface-glass-border)] bg-[rgb(var(--color-bg-secondary)/0.92)] p-0 pb-[env(safe-area-inset-bottom)] shadow-2xl backdrop-blur-2xl backdrop-saturate-150 backdrop:bg-black/60 backdrop:backdrop-blur-[4px] md:inset-0 md:top-0 md:m-auto md:max-h-[90dvh] md:rounded-2xl md:pb-0"
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div className="flex justify-center pt-2.5 md:hidden" aria-hidden="true">
        <span className="h-1 w-10 rounded-full bg-[rgb(var(--color-text-muted)/0.3)]" />
      </div>
      {children}
    </dialog>
  );
}
