import {
  onNextNativeBrowserPlacement,
  useNativeBrowserLayer,
  useNativeBrowserOverlay,
} from "../native-browser-overlays.js";
import { observeResize } from "@opensteer/shared/resizeObserver";
import {
  createContext,
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react";
import {
  PaneResizeHandle,
  usePersistedPaneSize,
  type PaneSizeRange,
  type SeamBeside,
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
// The saved preference has no fixed ceiling. Only the space beside the open tab limits it.
const dockWidthRange: PaneSizeRange = {
  defaultValue: 400,
  max: Number.POSITIVE_INFINITY,
  min: 340,
  step: 20,
};
/**
 * The sheet in the middle keeps at least this much beside the dock: a wide remembered dock gives
 * way, and the dock's seam pulled far past it puts the sheet away.
 */
const sheetFloor = 240;
/** The conversation opening out across the room a put-away place leaves. */
const openOut = { duration: 360, easing: "cubic-bezier(0.16, 1, 0.3, 1)" } as const;

/**
 * Talk is the conversation alone, in a column; Work puts a place in the
 * middle with the conversation docked beside it. On a desktop the
 * conversation never covers the place: opening or closing it slides it in
 * or out and the middle grows or shrinks to the room left, as a browser's
 * side panel does. The conversation is always the same element in the same
 * slot, so its draft, chip, scroll and focus survive every change of layout,
 * and only the person's choices change what shows. Its seam puts either side
 * away: the conversation pulled far under its least, the place pulled far under
 * its floor, when the conversation opens out across the room it leaves.
 */
export function WorkspaceLayout({
  children,
  middle,
}: {
  readonly children: ReactNode;
  readonly middle: ReactNode;
}) {
  const { dock, layout, nav, phone, work } = useWorkspace();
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
  const [dockMax, setDockMax] = useState(dockWidthRange.defaultValue);
  const [dockPreference, commitDockPreference] = usePersistedPaneSize(dockWidthKey, dockWidthRange);
  const keyboardInset = useVisualViewportKeyboardInset();

  const docked = work && !phone;
  const dockWidth = Math.min(dockPreference, dockMax);
  // The dock's width as it shows now, which leads `dockWidth` while its seam is held.
  const shownDock = useRef(dockWidth);
  const showDock = useCallback((width: number) => {
    shownDock.current = width;
    layoutRef.current?.style.setProperty("--dock-width", `${width}px`);
  }, []);
  const movingDock = useRef(false);
  const holdDock = useCallback(
    (moving: boolean) => {
      movingDock.current = moving;
      layout.hold(moving);
    },
    [layout],
  );

  useLayoutEffect(() => {
    const element = layoutRef.current;
    const middle = middleRef.current;
    if (!docked || !element || !middle) return;
    let followingSidebar = false;
    const measure = () => {
      const style = getComputedStyle(middle);
      const gutters = (parseFloat(style.paddingLeft) || 0) + (parseFloat(style.paddingRight) || 0);
      const max = Math.max(dockWidthRange.min, element.clientWidth - sheetFloor - gutters);
      // While the navigation sidebar moves, follow it without rendering the workspace per
      // frame. Publish the final limit to the separator when the sidebar settles.
      if (followingSidebar || (layout.get() === "dragging" && !movingDock.current)) {
        followingSidebar = layout.get() === "dragging";
        const width = Math.min(dockPreference, max);
        if (dock.open && width !== shownDock.current) showDock(width);
        if (followingSidebar) return;
      }
      setDockMax(max);
    };
    measure();
    const stopResize = observeResize([element], measure);
    const stopPhase = layout.subscribe(() => {
      if (followingSidebar && layout.get() !== "dragging") measure();
    });
    return () => {
      stopResize();
      stopPhase();
    };
  }, [dock.open, dockPreference, docked, layout, showDock]);

  // Letting the seam go now would put the place away. Held until the layout no longer docks, so
  // the place stays veiled, and the page above it, until it is gone.
  const [yielding, setYielding] = useState(false);
  if (yielding && !docked) setYielding(false);
  // A desktop page stands above the app: the app comes forward for the veil to cover it.
  const lifted = useNativeBrowserOverlay(yielding && docked);
  const placeSeam = useMemo<SeamBeside>(
    () => ({
      hint: "Release to hide computer",
      onHide: nav.hideComputer,
      onReach: setYielding,
    }),
    [nav.hideComputer],
  );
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
  // Open, the conversation stands at the width kept, even when a drag put either side away with the
  // seam held past it, and it comes back before its slot closed or beside a place again.
  useLayoutEffect(() => {
    if (docked && dock.open) showDock(dockWidth);
  }, [dock.open, dockWidth, docked, showDock]);
  // Left alone when the place is put away, the conversation opens out from where it stood across
  // the room the place leaves: its sheet is uncovered from the seam leftward, its contents already
  // where they rest, so nothing inside it moves or scales.
  const besidePlace = docked && dock.open;
  const wasBesidePlace = useRef(besidePlace);
  useLayoutEffect(() => {
    const was = wasBesidePlace.current;
    wasBesidePlace.current = besidePlace;
    const conversation = conversationRef.current;
    const room = layoutRef.current?.getBoundingClientRect();
    if (!was || work || phone || !conversation?.animate || !room) return;
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const box = conversation.getBoundingClientRect();
    const from = Math.round(room.right - shownDock.current - box.left);
    if (from < 1) return;
    const round = getComputedStyle(conversation).borderTopLeftRadius;
    const animation = conversation.animate(
      [
        { clipPath: `inset(0 0 0 ${from}px round ${round})` },
        { clipPath: `inset(0 0 0 0 round ${round})` },
      ],
      openOut,
    );
    return () => animation.cancel();
  }, [besidePlace, phone, work]);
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
    yielding && docked && lifted ? "workspace--yielding" : "",
    work && phone ? "workspace--phone-stage" : "",
  ];
  return (
    <div
      className={classes.filter(Boolean).join(" ")}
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
      {/* After the conversation, laid out before it: see workspace.css. */}
      {docked ? (
        <PaneResizeHandle
          ariaControls="workspace-conversation"
          ariaLabel="Resize conversation"
          beside={placeSeam}
          max={dockMax}
          min={dockWidthRange.min}
          onCommit={(width) => {
            // A click or an outward key at a temporary limit must keep the wider preference.
            if (width !== dockWidth) commitDockPreference(width);
          }}
          onHide={dock.close}
          onMovingChange={holdDock}
          range={dockWidthRange}
          show={showDock}
          side="right"
          value={dockWidth}
        />
      ) : null}
      {work ? null : <div className="workspace__beside" ref={setBeside} />}
    </div>
  );
}
