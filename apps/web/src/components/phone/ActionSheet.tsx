import { useEffect, useRef, type ReactNode } from "react";

/**
 * Bottom-anchored modal list (iOS action-sheet style) for the phone layout:
 * the trip ⋯ menu, stop details, the day menu. Backdrop tap and Escape close
 * it; the panel pads itself clear of the home indicator. Children are
 * free-form — use `.action-sheet-item` buttons/links for list rows.
 */
export function ActionSheet({
  open,
  onClose,
  title,
  children,
}: {
  open: boolean;
  onClose: () => void;
  title?: string;
  children: ReactNode;
}) {
  const panelRef = useRef<HTMLDivElement>(null);
  // Callers pass inline closures; keep the open/close effect keyed on `open` only.
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    if (!open) return;
    const returnFocusTo = document.activeElement as HTMLElement | null;
    panelRef.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onCloseRef.current();
    };
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
      returnFocusTo?.focus?.();
    };
  }, [open]);

  if (!open) return null;
  return (
    <div className="action-sheet-backdrop" onClick={(e) => e.target === e.currentTarget && onClose()}>
      <div
        ref={panelRef}
        className="action-sheet"
        role="dialog"
        aria-modal="true"
        aria-label={title}
        tabIndex={-1}
      >
        {title && <div className="action-sheet-title">{title}</div>}
        {children}
      </div>
    </div>
  );
}
