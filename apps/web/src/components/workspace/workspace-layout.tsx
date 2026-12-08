import { onNextNativeBrowserPlacement, useNativeBrowserLayer } from "../native-browser-overlays.js";
import { observeResize } from "@opensteer/shared/resizeObserver";
import {
  createContext,
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react";
import {
  PaneResizeHandle,
  usePersistedPaneSize,
  type PaneSizeRange,
} from "../pane-resize-handle.js";
import { useVisualViewportKeyboardInset } from "../visual-viewport-keyboard.js";
import { useWorkspace } from "./workspace-context.js";
import { useConnectionPillSlot } from "../connection-shell.js";
import { ToastToolbarContext, useToastPlacement } from "../toast.js";

/**
 * Beside the conversation alone, on the ground: where a wide conversation
 * opens one of its subagents without covering itself. Null while docked.
 */
export const BesideSlot = createContext<HTMLElement | null>(null);

const dockWidthKey = "opensteer.dock-width";
const dockWidthRange: PaneSizeRange = { defaultValue: 400, max: 560, min: 340, step: 20 };
/** The sheet in the middle keeps at least this much beside the dock: a wide remembered dock gives way. */
const sheetFloor = 240;

/**
 * Talk is the conversation alone, in a column; Work puts a place in the
 * middle with the conversation docked beside it. On a desktop the
 * conversation never covers the place: opening or closing it slides it in
 * or out and the middle grows or shrinks to the room left, as a browser's
 * side panel does. The conversation is always the same element in the same
 * slot, so its draft, chip, scroll and focus survive every change of layout,
 * and only the person's choices change what shows.
 */
export function WorkspaceLayout({
  children,
  middle,
}: {
  readonly children: ReactNode;
  readonly middle: ReactNode;
}) {
  const { dock, layout, phone, work } = useWorkspace();
  const layoutRef = useRef<HTMLDivElement | null>(null);
  const middleRef = useRef<HTMLDivElement | null>(null);
  const conversationRef = useRef<HTMLElement | null>(null);
  const [conversation, setConversation] = useState<HTMLElement | null>(null);
  const holdConversation = useCallback((element: HTMLElement | null) => {
    conversationRef.current = element;
    setConversation(element);
  }, []);
  const [toolbar, setToolbar] = useState<HTMLElement | null>(null);
  const [beside, setBeside] = useState<HTMLElement | null>(null);
  const setToastPlacement = useToastPlacement();
  // The widest the dock can be beside the middle's floor. Only this is kept, not the width it
  // comes from, so a sidebar dragged beside the workspace renders it only where the limit moves.
  const [dockMax, setDockMax] = useState(dockWidthRange.max);
  const [dockPreference, commitDockPreference] = usePersistedPaneSize(dockWidthKey, dockWidthRange);
  const keyboardInset = useVisualViewportKeyboardInset();

  useLayoutEffect(() => {
    const element = layoutRef.current;
    if (!element) return;
    const measure = () => {
      const width = Math.round(element.getBoundingClientRect().width);
      // The sheet's gutters are the middle's own (workspace.css), read rather than repeated here.
      const middle = middleRef.current ? getComputedStyle(middleRef.current) : null;
      const gutters =
        (parseFloat(middle?.paddingLeft ?? "") || 0) +
        (parseFloat(middle?.paddingRight ?? "") || 0);
      setDockMax(
        Math.max(dockWidthRange.min, Math.min(dockWidthRange.max, width - sheetFloor - gutters)),
      );
    };
    const stopResize = observeResize([element], measure);
    measure();
    return stopResize;
  }, []);

  const docked = work && !phone;
  const dockWidth = Math.min(dockPreference, dockMax);
  const conversationHidden = docked && !dock.open;
  const [slotOpen, setSlotOpen] = useState(dock.open);
  const [entering, setEntering] = useState(false);
  const nativeLayer = useNativeBrowserLayer();
  const shownOpen = useRef(dock.open);

  useLayoutEffect(() => {
    const conversation = conversationRef.current;
    if (!docked || !conversation || shownOpen.current === dock.open) {
      shownOpen.current = dock.open;
      setSlotOpen(dock.open);
      setEntering(false);
      layout.set("settled");
      return;
    }
    shownOpen.current = dock.open;
    let current = true;
    let animation: Animation | null = null;
    let frame = 0;
    let stopWaiting: (() => void) | null = null;
    layout.set("settling");
    const glide = () => {
      if (!current) return;
      setEntering(false);
      const still = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      if (!conversation.animate || still) {
        setSlotOpen(dock.open);
        layout.set("settled");
        return;
      }
      animation = conversation.animate(
        dock.open
          ? [
              { opacity: 0, transform: "translateX(24px)" },
              { opacity: 1, transform: "translateX(0)" },
            ]
          : [
              { opacity: 1, transform: "translateX(0)" },
              { opacity: 0, transform: "translateX(24px)" },
            ],
        { duration: dock.open ? 200 : 160, easing: "cubic-bezier(0.16, 1, 0.3, 1)", fill: "both" },
      );
      void animation.finished
        .then(() => {
          if (!current) return;
          if (!dock.open) setSlotOpen(false);
          layout.set("settled");
        })
        .catch(() => {
          if (current) {
            setSlotOpen(dock.open);
            layout.set("settled");
          }
        });
    };
    if (dock.open) {
      setEntering(true);
      setSlotOpen(true);
      // The page takes its final width before the conversation enters its slot.
      if (nativeLayer.live && !slotOpen) stopWaiting = onNextNativeBrowserPlacement(glide);
      else frame = requestAnimationFrame(glide);
    } else if (slotOpen) frame = requestAnimationFrame(glide);
    else layout.set("settled");
    return () => {
      current = false;
      cancelAnimationFrame(frame);
      animation?.cancel();
      stopWaiting?.();
    };
  }, [dock.open, docked, layout, nativeLayer.live]);
  useLayoutEffect(() => () => layout.set("settled"), [layout]);
  // Open, the conversation stands at the width kept, even when a drag put it away squeezed and it
  // comes back before its slot closed.
  useLayoutEffect(() => {
    if (dock.open) layoutRef.current?.style.setProperty("--dock-width", `${dockWidth}px`);
  }, [dock.open, dockWidth]);
  useLayoutEffect(() => {
    const inToolbar = phone || !dock.open;
    const element = inToolbar ? toolbar : conversationRef.current;
    setToastPlacement?.(work && element ? { element, toolbar: inToolbar } : null);
    return () => setToastPlacement?.(null);
  }, [dock.open, phone, setToastPlacement, toolbar, work]);

  // The conversation is the column with a title strip whenever it shows; a page alone keeps the
  // pill over the whole main column.
  useConnectionPillSlot(!phone && (!work || dock.open) ? conversation : null);

  const classes = [
    "workspace",
    work ? "workspace--work" : "workspace--talk",
    !slotOpen && docked ? "workspace--dock-closed" : "",
    conversationHidden && slotOpen ? "workspace--dock-exiting" : "",
    work && phone ? "workspace--phone-stage" : "",
  ];
  return (
    <div
      className={classes.filter(Boolean).join(" ")}
      data-slot="app-shell"
      ref={layoutRef}
      style={
        {
          // Put away, the dock has no width: one hidden mid-drag comes back at the width kept.
          ...(docked && !slotOpen ? {} : { "--dock-width": `${dockWidth}px` }),
          "--keyboard-inset": `${keyboardInset}px`,
        } as CSSProperties
      }
    >
      <div className="workspace__middle" hidden={!work} ref={middleRef}>
        <ToastToolbarContext.Provider value={setToolbar}>{middle}</ToastToolbarContext.Provider>
      </div>
      {docked ? (
        <PaneResizeHandle
          ariaControls="workspace-conversation"
          ariaLabel="Resize conversation"
          max={dockMax}
          min={dockWidthRange.min}
          onCommit={commitDockPreference}
          onHide={dock.close}
          onMovingChange={layout.hold}
          range={dockWidthRange}
          show={(width) => layoutRef.current?.style.setProperty("--dock-width", `${width}px`)}
          side="right"
          value={dockWidth}
        />
      ) : null}
      <section
        aria-hidden={conversationHidden}
        aria-label="Conversation"
        className={`workspace__conversation${entering ? " workspace__conversation--entering" : ""}`}
        id="workspace-conversation"
        inert={conversationHidden}
        ref={holdConversation}
      >
        <BesideSlot value={work ? null : beside}>{children}</BesideSlot>
      </section>
      {work ? null : <div className="workspace__beside" ref={setBeside} />}
    </div>
  );
}
