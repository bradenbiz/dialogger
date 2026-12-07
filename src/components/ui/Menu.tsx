import { useEffect, useId, useRef, useState, type ComponentProps, type ReactNode } from "react";
import { autoUpdate, flip, offset, shift, useFloating } from "@floating-ui/react-dom";

interface MenuTriggerProps {
  popoverTarget: string;
  "aria-expanded": boolean;
}

interface MenuProps {
  /** Renders the button that opens the menu; spread the given props onto it. */
  trigger: (props: MenuTriggerProps) => ReactNode;
  /**
   * Where the menu sits relative to the trigger's parent element (the anchor):
   * `offsetTop` px below the anchor's top edge, lined up with its left or right edge.
   */
  offsetTop: number;
  align?: "left" | "right";
  /** Panel classes (size, border, background, shadow, padding). */
  className?: string;
  /** Called when the native popover opens or closes. */
  onOpenChange?: (open: boolean) => void;
  /** Menu content, rendered only while open. A function receives `close`. */
  children: ReactNode | ((close: () => void) => ReactNode);
}

/**
 * Dropdown panel: a native popover (the browser closes it on outside click or Escape and
 * draws it in the top layer) positioned by Floating UI, which flips or shifts it to stay
 * on screen near the viewport edges.
 *
 * It's a disclosure, not an ARIA `menu`: panels hold forms, inputs, and rows with their own
 * buttons, which the menu pattern doesn't allow. The browser puts the popover right after its
 * trigger in Tab order, and returns focus to the trigger when it closes.
 */
export function Menu({
  trigger,
  offsetTop,
  align = "left",
  className = "",
  onOpenChange,
  children,
}: MenuProps) {
  const id = useId();
  const popoverRef = useRef<HTMLDivElement>(null);
  const onOpenChangeRef = useRef(onOpenChange);
  onOpenChangeRef.current = onOpenChange;
  const [open, setOpen] = useState(false);

  const { refs, floatingStyles, update, isPositioned } = useFloating({
    open,
    strategy: "fixed",
    placement: align === "left" ? "bottom-start" : "bottom-end",
    // top/left instead of a transform, so tooltips inside the menu can use position: fixed
    transform: false,
    middleware: [
      offset(({ rects }) => offsetTop - rects.reference.height),
      flip({ padding: 8 }),
      shift({ padding: 8 }),
    ],
  });

  useEffect(() => {
    const popover = popoverRef.current;
    if (!popover?.parentElement) return;
    refs.setReference(popover.parentElement);
    const onToggle = (e: Event) => {
      const next = (e as ToggleEvent).newState === "open";
      setOpen(next);
      onOpenChangeRef.current?.(next);
    };
    popover.addEventListener("toggle", onToggle);
    return () => popover.removeEventListener("toggle", onToggle);
  }, [refs]);

  // Track the anchor (scrolling, resizing) only while open
  useEffect(() => {
    const popover = popoverRef.current;
    const anchor = popover?.parentElement;
    if (!open || !popover || !anchor) return;
    return autoUpdate(anchor, popover, update);
  }, [open, update]);

  const close = () => popoverRef.current?.hidePopover();

  return (
    <>
      {trigger({ popoverTarget: id, "aria-expanded": open })}
      <div
        ref={(el) => {
          popoverRef.current = el;
          refs.setFloating(el);
        }}
        id={id}
        popover="auto"
        // Hidden until the first position is computed, so it never flashes at 0,0
        style={{ ...floatingStyles, visibility: isPositioned ? undefined : "hidden" }}
        // Reset the UA popover box (inset: 0, margin: auto, padding, colors); Floating UI sets top/left
        className={`m-0 p-0 inset-auto overflow-visible text-inherit ${className}`}
      >
        {open && (typeof children === "function" ? children(close) : children)}
      </div>
    </>
  );
}

/** A full-width row button that closes its popover after running `onSelect`. */
export function MenuItem({
  onSelect,
  className = "cursor-pointer disabled:cursor-not-allowed disabled:opacity-40 w-full text-left px-3 py-2 hover:bg-stone-50 disabled:hover:bg-transparent text-stone-700 font-medium",
  ...props
}: Omit<ComponentProps<"button">, "onClick"> & { onSelect: () => void }) {
  return (
    <button
      type="button"
      {...props}
      className={className}
      onClick={(e) => {
        onSelect();
        (e.currentTarget.closest("[popover]") as HTMLElement | null)?.hidePopover();
      }}
    />
  );
}
