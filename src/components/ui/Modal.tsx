import { useEffect, useId, useRef, type ReactNode } from "react";
import X from "lucide-react/icons/x";

interface ModalProps {
  title: ReactNode;
  description?: ReactNode;
  /** Optional icon tile shown before the title. */
  icon?: ReactNode;
  /** Color classes for the icon tile, e.g. "bg-blue-50 border-blue-200 text-blue-700". */
  iconClassName?: string;
  /** Size/layout classes for the panel, e.g. "max-w-lg" or "max-w-2xl max-h-[88vh] flex flex-col". */
  panelClassName?: string;
  onClose: () => void;
  children: ReactNode;
}

/**
 * Centered modal panel with a header and close button, rendered in a native <dialog>.
 * The browser provides focus trapping, Escape to close, inert background, and focus
 * return. Render it conditionally: it opens on mount and calls onClose to be removed.
 */
export function Modal({
  title,
  description,
  icon,
  iconClassName = "",
  panelClassName = "",
  onClose,
  children,
}: ModalProps) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();

  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    // The parent unmounts us to close, after which the browser can't restore focus itself
    const opener = document.activeElement as HTMLElement | null;
    dialog.showModal();
    // showModal() focuses the first focusable element (the close button). React's
    // autoFocus can't help: it runs while the dialog is still hidden. Fields that should
    // start focused carry data-autofocus instead.
    dialog.querySelector<HTMLElement>("[data-autofocus]")?.focus();
    return () => {
      dialog.close();
      opener?.focus();
    };
  }, []);

  return (
    <dialog
      ref={ref}
      aria-labelledby={titleId}
      // Escape fires `cancel`; let the parent unmount us instead of closing in place
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      className="m-0 p-0 w-screen h-screen max-w-none max-h-none border-0 bg-transparent text-inherit overflow-visible backdrop:bg-transparent"
    >
      <div className="fixed inset-0 z-50 bg-stone-900/40 backdrop-blur-xs flex items-center justify-center p-4">
        <div
          className={`bg-white border border-stone-200 rounded-2xl shadow-xl w-full overflow-hidden ${panelClassName}`}
        >
          <div className="px-5 py-4 border-b border-stone-200 flex items-center justify-between">
            <div className={icon ? "flex items-center gap-2.5" : undefined}>
              {icon && (
                <div
                  className={`w-8 h-8 rounded-lg border flex items-center justify-center ${iconClassName}`}
                >
                  {icon}
                </div>
              )}
              <div>
                <h2 id={titleId} className="font-display text-base font-semibold text-stone-900">
                  {title}
                </h2>
                {description && <p className="text-xs text-stone-500">{description}</p>}
              </div>
            </div>
            <button
              type="button"
              onClick={onClose}
              aria-label="Close"
              className="cursor-pointer p-1.5 rounded-lg text-stone-400 hover:bg-stone-100 hover:text-stone-700"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
          {children}
        </div>
      </div>
    </dialog>
  );
}
