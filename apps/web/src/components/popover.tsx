import {
  isOverNativeBrowserStage,
  useNativeBrowserLayer,
  useNativeBrowserOverlay,
} from "./native-browser-overlays.js";
import { observeResize } from "@opensteer/shared/resizeObserver";
import {
  createContext,
  useContext,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  type RefObject,
} from "react";
import { createPortal } from "react-dom";
import { desktopBridge } from "../desktop/desktop-bridge.js";
import { appWindowFocused, observeAppWindowFocus } from "../desktop/window-focus.js";
import { WindowLayer } from "./window-layer.js";

const focusableSelector =
  'button:not(:disabled), a[href], input:not(:disabled), [tabindex]:not([tabindex="-1"])';

/**
 * A surface that shows its menus in place of its own content rather than
 * floating them, such as Point and ask's card: every `Popover` opened inside
 * it is drawn into `slot`, one at a time. `onPresent` hands the surface a
 * sheet's close; opening the next closes the one before. Its return withdraws
 * the sheet once it has closed.
 */
export interface PopoverSheetSurface {
  readonly slot: HTMLElement;
  readonly onPresent: (close: () => void) => () => void;
}
export const PopoverSheetHost = createContext<PopoverSheetSurface | null>(null);

// A panel can live in another window's document (a desktop panel window), so
// nothing here trusts `instanceof` against this window's constructors.
const isNode = (value: unknown): value is Node =>
  typeof value === "object" && value !== null && typeof (value as Node).nodeType === "number";
const isElement = (value: unknown): value is Element => isNode(value) && value.nodeType === 1;
const focusable = (value: unknown): value is HTMLElement =>
  isElement(value) && typeof (value as HTMLElement).focus === "function";

/** A submenu's panel, mapped to the panel it flies out of. */
const parents = new WeakMap<Element, HTMLElement>();
/** Whether `target` is inside `panel` or in a submenu flown out of it, at any depth. */
function withinPanel(panel: HTMLElement, target: Node): boolean {
  let current: Element | null = isElement(target)
    ? target.closest(".popover")
    : (target.parentElement?.closest(".popover") ?? null);
  while (current) {
    if (current === panel) return true;
    current = parents.get(current) ?? null;
  }
  return panel.contains(target);
}

interface PopoverProps {
  /** The trigger element the panel anchors to. */
  anchor: HTMLElement;
  /**
   * A context menu's point: the panel hangs from it and opens downward, as a
   * system menu does, flipping up only when there is no room. Focus still
   * returns to `anchor`.
   */
  at?: { readonly x: number; readonly y: number } | undefined;
  children: ReactNode;
  className?: string;
  /** Names the panel for the control whose `aria-controls` points at it. */
  id?: string | undefined;
  label: string;
  onClose: () => void;
  onEscape?: (() => void) | undefined;
  /**
   * Where focus goes back to on close, when that is not the anchor: a panel
   * opened from a control elsewhere hangs where it belongs and still returns
   * the reader to what they pressed. A press on it is the control's own, not
   * one outside; the rest of the anchor is outside like anything else.
   */
  returnFocusTo?: HTMLElement | null;
  role?: "dialog" | "menu";
  /**
   * A submenu: the panel flies out beside `anchor` (a row of `parent`), as a
   * system menu's does, and a press inside it never closes the parent.
   */
  parent?: HTMLElement | null;
  /** Open under the anchor, flipping above only without room: a control at the top of a page. */
  below?: boolean;
  /** Line the panel's trailing edge up with the anchor's: a control at the end of a row. */
  align?: "end" | "start";
  /** As wide as the anchor, edge to edge: a menu that belongs to a full-width button. */
  matchAnchorWidth?: boolean;
}

/**
 * The shared anchored overlay: renders into a portal so no scroll container
 * clips it, opens above its anchor (composer controls sit at the bottom of
 * the screen) and flips below when there is no room. Escape and outside
 * pointer-down close it, and so does its anchor leaving the layout (a
 * composer control folded away by a narrower composer); focus starts on the
 * checked item and returns to the trigger on Escape or selection unless the
 * item sent it elsewhere. Arrow keys rove through the items.
 *
 * Inside a `PopoverSheetHost` it is a sheet instead: drawn in the host's slot,
 * in place of what the host shows, with the same keys, focus and dismissal.
 */
export function Popover(props: PopoverProps) {
  const host = useContext(PopoverSheetHost);
  // A sheet is part of a surface that already holds its own place above any
  // native view; only a floating panel needs one of its own.
  const panelRef = usePopoverDismissal(props, host === null);
  const ready = useNativeBrowserOverlay(host === null, undefined, "popover");
  if (host) return <PopoverSheet host={host} panelRef={panelRef} {...props} />;
  return ready ? <PopoverContent panelRef={panelRef} {...props} /> : null;
}

type PanelProps = PopoverProps & { readonly panelRef: RefObject<HTMLDivElement | null> };

// A submenu owns Escape from the moment it opens, even before its panel is drawn.
const submenuParents = new WeakSet<HTMLElement>();

function usePopoverDismissal(props: PopoverProps, floating: boolean) {
  const { anchor, parent } = props;
  const panelRef = useRef<HTMLDivElement | null>(null);
  const native = useNativeBrowserLayer().live;
  const close = useEffectEvent(props.onClose);
  const escape = useEffectEvent(props.onEscape ?? props.onClose);
  const trigger = useEffectEvent(() => props.returnFocusTo ?? anchor);
  const overStage = useEffectEvent(
    (target: Node) => floating && native && isOverNativeBrowserStage(target),
  );

  // Listen on mount, including while the desktop is still raising the overlay.
  useLayoutEffect(() => {
    const doc = anchor.ownerDocument;
    const view = doc.defaultView;
    if (parent) submenuParents.add(parent);
    let dismissed = false;
    const dismiss = () => {
      if (dismissed) return;
      dismissed = true;
      close();
    };
    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target;
      const panel = panelRef.current;
      if (!isNode(target) || trigger().contains(target) || (panel && withinPanel(panel, target)))
        return;
      if (overStage(target)) {
        event.preventDefault();
        event.stopPropagation();
      }
      dismiss();
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.isComposing || dismissed) return;
      if (panelRef.current && submenuParents.has(panelRef.current)) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      escape();
    };
    doc.addEventListener("pointerdown", handlePointerDown, true);
    doc.addEventListener("keydown", handleKeyDown, true);
    view?.addEventListener("blur", dismiss);
    let stopFocus: (() => void) | undefined;
    if (
      view === window &&
      typeof desktopBridge()?.browserPresentation?.windowFocused === "function"
    ) {
      // The desktop snapshot starts false until its first reply. Only a loss
      // of known focus is deactivation. DOM blur also works before that reply.
      let focused = appWindowFocused();
      stopFocus = observeAppWindowFocus(() => {
        const next = appWindowFocused();
        if (focused && !next) dismiss();
        focused = next;
      });
    }
    return () => {
      if (parent) submenuParents.delete(parent);
      doc.removeEventListener("pointerdown", handlePointerDown, true);
      doc.removeEventListener("keydown", handleKeyDown, true);
      view?.removeEventListener("blur", dismiss);
      stopFocus?.();
      // An outside press or deactivation leaves focus to the new destination.
      if (!dismissed) returnFocus(panelRef.current, anchor, trigger());
    };
  }, [anchor, parent]);
  return panelRef;
}

/** Initial focus: the field that asks for it, else the checked item, else the first item. */
function focusInitial(panel: HTMLElement | null) {
  const initial =
    panel?.querySelector<HTMLElement>("[data-autofocus]") ??
    panel?.querySelector<HTMLElement>('[aria-checked="true"]') ??
    panel?.querySelector<HTMLElement>(focusableSelector);
  (initial ?? panel)?.focus();
}

/**
 * Focus comes back only from the panel, or from nowhere once the panel has
 * gone: an item that sent it on (a field it chose, a dialog) keeps it there.
 * A target or anchor no longer on the page is never focused.
 */
function returnFocus(panel: HTMLElement | null, anchor: HTMLElement, back: HTMLElement) {
  const active = anchor.ownerDocument.activeElement;
  if (
    focusable(active) &&
    active !== anchor.ownerDocument.body &&
    !(panel && withinPanel(panel, active))
  )
    return;
  (back.isConnected ? back : anchor.isConnected ? anchor : null)?.focus();
}

/** Arrow keys, Home and End rove through a panel's items. */
function rove(event: ReactKeyboardEvent<HTMLDivElement>, panel: HTMLElement | null) {
  if (!["ArrowDown", "ArrowUp", "End", "Home"].includes(event.key)) return;
  // A slider's keys all step its value, and Home/End inside a text field
  // move the caret: neither moves the roving focus.
  const target = event.target as HTMLElement;
  if (
    target.tagName === "INPUT" &&
    ((target as HTMLInputElement).type === "range" || event.key === "Home" || event.key === "End")
  ) {
    return;
  }
  if (!panel) return;
  const items = [...panel.querySelectorAll<HTMLElement>(focusableSelector)];
  if (items.length === 0) return;
  event.preventDefault();
  // A submenu's keys are its own, never also its parent's.
  event.stopPropagation();
  const active = panel.ownerDocument.activeElement;
  const index = focusable(active) ? items.indexOf(active) : -1;
  const nextIndex =
    event.key === "Home"
      ? 0
      : event.key === "End"
        ? items.length - 1
        : event.key === "ArrowDown"
          ? index < 0
            ? 0
            : (index + 1) % items.length
          : index < 0
            ? items.length - 1
            : (index - 1 + items.length) % items.length;
  items[nextIndex]?.focus();
}

function PopoverContent({
  anchor,
  at,
  children,
  className,
  id,
  label,
  onClose,
  panelRef,
  role = "menu",
  parent = null,
  below = false,
  align = "start",
  matchAnchorWidth = false,
}: PanelProps) {
  const close = useEffectEvent(onClose);
  const atX = at?.x;
  const atY = at?.y;
  // Positions imperatively (not via state) so the panel is visible within the
  // first commit — before the focus effect runs.
  useLayoutEffect(() => {
    const panel = panelRef.current;
    if (!panel) return;
    const view = anchor.ownerDocument.defaultView ?? window;
    const viewport = view.visualViewport;
    const position = () => {
      if (anchor.getClientRects().length === 0) {
        close();
        return;
      }
      const anchorRect = anchor.getBoundingClientRect();
      if (matchAnchorWidth) panel.style.width = `${anchorRect.width}px`;
      const margin = 10;
      const gap = 8;
      const width = view.innerWidth;
      // A software keyboard can shorten and pan the visible area without resizing the window.
      const visible = viewport?.scale === 1 && viewport.height < view.innerHeight ? viewport : null;
      const start = visible ? Math.max(0, visible.offsetTop) : 0;
      const height = visible ? start + visible.height : view.innerHeight;
      panel.style.maxHeight = visible ? `${Math.max(0, visible.height - 2 * margin)}px` : "";
      const panelRect = panel.getBoundingClientRect();
      let left: number;
      let top: number;
      if (parent) {
        // Beside the row it came from, its first item level with that row;
        // to the left only when the right has no room.
        const right = parent.getBoundingClientRect().right + 2;
        left =
          right + panelRect.width <= width - margin
            ? right
            : Math.max(margin, parent.getBoundingClientRect().left - panelRect.width - 2);
        top = Math.max(margin, Math.min(anchorRect.top - 7, height - panelRect.height - margin));
      } else if (atX !== undefined && atY !== undefined) {
        const underAt = atY + 2;
        left = Math.min(Math.max(atX, margin), Math.max(margin, width - panelRect.width - margin));
        top = Math.max(
          margin,
          underAt + panelRect.height <= height - margin ? underAt : atY - panelRect.height - 2,
        );
      } else {
        left = Math.min(
          Math.max(align === "end" ? anchorRect.right - panelRect.width : anchorRect.left, margin),
          Math.max(margin, width - panelRect.width - margin),
        );
        const above = anchorRect.top - panelRect.height - gap;
        const under = anchorRect.bottom + gap;
        top = Math.max(
          below
            ? under + panelRect.height <= height - margin || above < margin
              ? Math.min(under, height - panelRect.height - margin)
              : above
            : above >= margin
              ? above
              : Math.min(under, height - panelRect.height - margin),
          margin,
        );
      }
      panel.style.left = `${left}px`;
      // The anchor itself may still be behind the keyboard.
      panel.style.top = `${Math.max(start + margin, Math.min(top, height - panelRect.height - margin))}px`;
      panel.style.visibility = "visible";
    };
    let scrollFrame = 0;
    const schedulePosition = () => {
      if (scrollFrame !== 0) return;
      scrollFrame = view.requestAnimationFrame(() => {
        scrollFrame = 0;
        position();
      });
    };
    position();
    const stopResize = observeResize([panel, anchor], position);
    viewport?.addEventListener("resize", schedulePosition);
    viewport?.addEventListener("scroll", schedulePosition);
    view.addEventListener("resize", schedulePosition);
    view.addEventListener("scroll", schedulePosition, { capture: true, passive: true });
    return () => {
      if (scrollFrame !== 0) view.cancelAnimationFrame(scrollFrame);
      stopResize();
      viewport?.removeEventListener("resize", schedulePosition);
      viewport?.removeEventListener("scroll", schedulePosition);
      view.removeEventListener("resize", schedulePosition);
      view.removeEventListener("scroll", schedulePosition, { capture: true });
    };
  }, [align, anchor, atX, atY, below, matchAnchorWidth, parent]);

  useLayoutEffect(() => {
    const panel = panelRef.current;
    if (!panel || !parent) return;
    parents.set(panel, parent);
    return () => {
      parents.delete(panel);
    };
  }, [parent]);

  useEffect(() => {
    focusInitial(panelRef.current);
  }, []);

  return (
    <WindowLayer>
      <div
        aria-label={label}
        className={className ? `popover ${className}` : "popover"}
        id={id}
        onKeyDown={(event) => rove(event, panelRef.current)}
        ref={panelRef}
        role={role}
        style={{ visibility: "hidden" }}
        tabIndex={-1}
      >
        {children}
      </div>
    </WindowLayer>
  );
}

/**
 * A popover drawn as its host's sheet. It is deliberately not a `.popover`: it
 * takes the host's width and look, never a floating panel's position, size or
 * shadow. A submenu opened from a sheet is drawn in place, inside it.
 */
function PopoverSheet({
  host,
  children,
  className,
  id,
  label,
  onClose,
  panelRef,
  role = "menu",
  parent = null,
}: PanelProps & { readonly host: PopoverSheetSurface }) {
  const close = useEffectEvent(onClose);
  const nested = parent !== null;

  // Presented before paint, so the host swaps its content for the sheet in
  // one frame; presenting closes any sheet already shown.
  useLayoutEffect(() => {
    if (nested) return;
    return host.onPresent(() => close());
  }, [host, nested]);

  useEffect(() => {
    focusInitial(panelRef.current);
  }, []);

  const sheet = (
    <div
      aria-label={label}
      className={className ? `point-sheet ${className}` : "point-sheet"}
      id={id}
      onKeyDown={(event) => rove(event, panelRef.current)}
      ref={panelRef}
      role={role}
      tabIndex={-1}
    >
      {children}
    </div>
  );
  return nested ? sheet : createPortal(sheet, host.slot);
}
