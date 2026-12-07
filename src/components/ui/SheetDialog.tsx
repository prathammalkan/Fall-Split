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
      className="sheet-dialog-surface fixed inset-x-0 top-auto bottom-0 m-0 mt-auto max-h-[86dvh] w-full max-w-lg overflow-y-auto rounded-t-[28px] border border-[var(--surface-glass-border)] bg-[rgb(var(--color-bg-secondary))] p-0 pb-[env(safe-area-inset-bottom)] text-[rgb(var(--color-text-primary))] shadow-2xl backdrop:bg-black/65 backdrop:backdrop-blur-[6px] md:inset-0 md:top-0 md:m-auto md:max-h-[90dvh] md:rounded-3xl md:pb-0"
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div className="flex justify-center pt-2.5 pb-0.5 md:hidden" aria-hidden="true">
        <span className="h-1 w-9 rounded-full bg-[rgb(var(--color-text-muted)/0.32)]" />
      </div>
      {children}
    </dialog>
  );
}
