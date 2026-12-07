import {
  cloneElement,
  useEffect,
  useId,
  useRef,
  useState,
  type FocusEvent,
  type ReactElement,
  type ReactNode,
  type Ref,
  type SyntheticEvent,
} from "react";
import { createPortal } from "react-dom";
import {
  arrow,
  autoUpdate,
  flip,
  offset,
  shift,
  useFloating,
  type Placement,
} from "@floating-ui/react-dom";

/** The side of the tooltip that faces its trigger, where the arrow goes. */
const ARROW_SIDE = { top: "bottom", bottom: "top", left: "right", right: "left" } as const;

const OPEN_DELAY_MS = 400;

type Handler<E> = ((event: E) => void) | undefined;

interface TriggerProps {
  ref?: Ref<HTMLElement>;
  onMouseEnter?: Handler<SyntheticEvent>;
  onMouseLeave?: Handler<SyntheticEvent>;
  onFocus?: Handler<FocusEvent>;
  onBlur?: Handler<FocusEvent>;
  onPointerDown?: Handler<SyntheticEvent>;
}

interface TooltipProps {
  content: ReactNode;
  /**
   * Also use the content as the trigger's accessible name. Set this for icon-only buttons
   * (and buttons whose text is hidden at some sizes), which `title` used to name.
   */
  label?: boolean;
  placement?: Placement;
  /** A single element; it gets the hover/focus handlers and ref, with no wrapper added. */
  children: ReactElement<TriggerProps>;
}

function setRef<T>(ref: Ref<T> | undefined, value: T | null) {
  if (typeof ref === "function") ref(value);
  else if (ref) ref.current = value;
}

/**
 * Hover/focus tooltip positioned by Floating UI. Replaces native `title` popups.
 * Opens after a short hover or on keyboard focus; Escape, pointer down, or leaving closes it.
 */
export function Tooltip({ content, label = false, placement = "bottom", children }: TooltipProps) {
  const [open, setOpen] = useState(false);
  const id = useId();
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const arrowRef = useRef<HTMLDivElement>(null);
  const {
    refs,
    floatingStyles,
    elements,
    middlewareData,
    placement: finalPlacement,
  } = useFloating({
    open,
    placement,
    strategy: "fixed",
    transform: false,
    whileElementsMounted: autoUpdate,
    // The arrow points at the trigger even when shift() slides the tooltip away from an edge
    middleware: [
      offset(8),
      flip({ padding: 8 }),
      shift({ padding: 8 }),
      arrow({ element: arrowRef, padding: 6 }),
    ],
  });
  const arrowSide = ARROW_SIDE[finalPlacement.split("-")[0] as keyof typeof ARROW_SIDE];

  const show = (delay: number) => {
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setOpen(true), delay);
  };
  const hide = () => {
    clearTimeout(timer.current);
    setOpen(false);
  };
  useEffect(() => () => clearTimeout(timer.current), []);

  // Escape closes the tooltip (and still reaches an enclosing dialog, as before)
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => e.key === "Escape" && hide();
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [open]);

  const { props } = children;
  // Draw inside the nearest top-layer ancestor (an open <dialog> or popover menu);
  // a tooltip portaled to <body> would sit underneath it.
  const root = (elements.reference as Element | null)?.closest<HTMLElement>("dialog, [popover]");

  return (
    <>
      {cloneElement(children, {
        ref: (el: HTMLElement | null) => {
          refs.setReference(el);
          setRef(props.ref, el);
        },
        onMouseEnter: (e: SyntheticEvent) => {
          props.onMouseEnter?.(e);
          show(OPEN_DELAY_MS);
        },
        onMouseLeave: (e: SyntheticEvent) => {
          props.onMouseLeave?.(e);
          hide();
        },
        // Keyboard focus only, so clicking a button doesn't pop its tooltip
        onFocus: (e: FocusEvent) => {
          props.onFocus?.(e);
          if (e.currentTarget.matches(":focus-visible")) show(0);
        },
        onBlur: (e: FocusEvent) => {
          props.onBlur?.(e);
          hide();
        },
        onPointerDown: (e: SyntheticEvent) => {
          props.onPointerDown?.(e);
          hide();
        },
        // A labelling tooltip already names the trigger; describing it too reads it twice
        ...(label && typeof content === "string"
          ? { "aria-label": content }
          : open
            ? { "aria-describedby": id }
            : {}),
      } as Partial<TriggerProps>)}
      {open &&
        createPortal(
          <div
            ref={refs.setFloating}
            id={id}
            role="tooltip"
            style={floatingStyles}
            className="z-[1000] pointer-events-none max-w-xs rounded-md bg-stone-900 px-2 py-1 text-[11px] font-medium leading-snug text-white shadow-lg"
          >
            <div
              ref={arrowRef}
              aria-hidden
              className="absolute w-2 h-2 rotate-45 bg-stone-900"
              style={{
                left: middlewareData.arrow?.x,
                top: middlewareData.arrow?.y,
                [arrowSide]: -4,
              }}
            />
            {content}
          </div>,
          root ?? document.body
        )}
    </>
  );
}
