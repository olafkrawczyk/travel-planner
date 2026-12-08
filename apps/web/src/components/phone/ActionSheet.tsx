import { createContext, useContext, useEffect, useRef, type ReactNode } from "react";
import { createPortal } from "react-dom";

/**
 * Element action sheets portal into (the phone screen root). Rendering in
 * place would trap the backdrop inside whatever stacking context the caller
 * sits in (e.g. `.phone-sheet`), leaving the top bar and FAB painted over it
 * and tappable. Falls back to `document.body`.
 */
export const ActionSheetRoot = createContext<HTMLElement | null>(null);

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
  const portalRoot = useContext(ActionSheetRoot);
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
  return createPortal(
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
    </div>,
    portalRoot ?? document.body,
  );
}
