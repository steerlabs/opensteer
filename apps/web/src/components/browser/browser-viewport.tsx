import { createBrowserTouchGesture } from "@opensteer/shared/browserTouch";
import type { EditingOperation } from "@opensteer/client/editing";
import {
  RemoteEditingProxy,
  type RemoteEditingProxyHandle,
} from "../remote-editing/remote-editing-proxy.js";
import { BrowserEditingStore, autofillKey, type BrowserEditingState } from "@opensteer/client/host";
import type { PersonFillAnchor } from "@opensteer/protocol";
import type { EditingCaret, EditingContext } from "@opensteer/protocol/editing";
import { StreamedContextMenu, type StreamedMenuAction } from "./streamed-context-menu.js";
import { autofillOptionId, useAutofillResultNotice } from "./autofill-chooser.js";
import { StreamedAutofill, type AutofillFieldBox } from "./streamed-autofill.js";
import type { DesktopWindowRect } from "@opensteer/protocol/desktop";
import type { BrowserViewerSurface } from "@opensteer/protocol/browser-tabs";
import { BrowserCropCue } from "./browser-crop-cue.js";
import { viewerPictureStatus, type MediaPictureSource } from "./browser-picture.js";
import { MediaStreamCanvas } from "../../media/media-stream-canvas.js";
import type { ViewerSurfaceSnapshot } from "../../media/media-viewer-client.js";
import {
  browserPictureContentRect,
  type BrowserFrameRect,
} from "@opensteer/shared/browserPresentation";
import { observeResize } from "@opensteer/shared/resizeObserver";
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type PointerEvent,
  type ReactNode,
  type Ref,
  type RefObject,
} from "react";
import { browserViewportFits } from "@opensteer/protocol";
import { useOptionalWorkspace, type LayoutPhase } from "../workspace/workspace-context.js";
import type {
  BrowserCommand,
  BrowserFrameStore,
  BrowserFrameView,
  BrowserTabSummary,
} from "@opensteer/client/host";

export interface BrowserKeyboardHandle {
  readonly focus: () => void;
}

type BrowserSizeOwner = BrowserViewerSurface["sizeOwner"];

/** The focused view keeps the shared active page at its panel size. */
export function BrowserViewport({
  activeSurfaceId,
  documentId,
  canInput,
  cover,
  openingStill,
  inputEpoch,
  keyboardRef,
  frames,
  pictureSource,
  pictureKey,
  onPictureState,
  onFramePresented,
  pageFollowsView = true,
  phoneLayout = false,
  live,
  occluded,
  onCommand,
  onFitAvailable,
  onOpenLink,
  onLeave,
  onTouchTap,
  sessionId,
  sizeOwner,
  viewportRef: sharedViewportRef,
  visible,
}: {
  activeSurfaceId: BrowserTabSummary["id"] | null;
  documentId?: string | undefined;
  /**
   * The control socket is admitted to this page and nothing covers it: keys, text, editing and
   * clipboard go to the page. Pointer input also waits for a picture from the current subscription.
   */
  canInput: boolean;
  /** Drawn over the picture itself, such as its "Last picture" chip. */
  cover?: ReactNode;
  openingStill?: ReactNode;
  inputEpoch?: string | undefined;
  keyboardRef?: Ref<BrowserKeyboardHandle> | undefined;
  frames: BrowserFrameStore;
  /** What draws the page's pictures; null where nothing can. */
  pictureSource: MediaPictureSource | null;
  /** A new key subscribes to the picture again: Retry. */
  pictureKey?: number | undefined;
  /** The picture subscription's state (never called per frame). */
  onPictureState?: ((snapshot: ViewerSurfaceSnapshot | null) => void) | undefined;
  /** Each picture geometry once it is on screen, so a target that waits for a reply gets one. */
  onFramePresented?: ((frame: BrowserFrameView) => void) | undefined;
  /**
   * The browser sizes the page to this view. One on a computer not yet
   * updated keeps its size, so, as on a phone, the person fits it.
   */
  pageFollowsView?: boolean | undefined;
  phoneLayout?: boolean | undefined;
  live: boolean;
  occluded: boolean;
  onCommand: (command: BrowserCommand) => boolean | void;
  onOpenLink: (url: string) => void;
  onFitAvailable?: ((available: boolean) => void) | undefined;
  /** F6 inside the page: the person wants their keyboard back, at the composer. */
  onLeave?: (() => void) | undefined;
  /** A finger tapped the page, which is when a text field there may want the keyboard. */
  onTouchTap?: (() => void) | undefined;
  sessionId: string;
  sizeOwner?: BrowserSizeOwner;
  viewportRef?: RefObject<HTMLDivElement | null>;
  visible: boolean;
}) {
  const ownViewportRef = useRef<HTMLDivElement>(null);
  const viewportRef = sharedViewportRef ?? ownViewportRef;
  const textInputRef = useRef<RemoteEditingProxyHandle>(null);
  const measureRef = useRef<(() => void) | null>(null);
  const layout = useOptionalWorkspace()?.layout ?? null;
  const eligibilityRef = useRef({ phoneLayout, live, sizeOwner, visible });
  eligibilityRef.current = { phoneLayout, live, sizeOwner, visible };
  const activeSurfaceRef = useRef(activeSurfaceId);
  activeSurfaceRef.current = activeSurfaceId;
  const [stageSize, setStageSize] = useState<BrowserViewportSize | null>(null);
  const [followPending, setFollowPending] = useState(false);
  const [stageBox, setStageBox] = useState<{
    readonly left: number;
    readonly top: number;
    readonly width: number;
    readonly height: number;
  } | null>(null);
  const fitAvailableRef = useRef(onFitAvailable);
  fitAvailableRef.current = onFitAvailable;
  const [frame, setFrame] = useState<BrowserFrameView | null>(null);
  const [pictureSnapshot, setPictureSnapshot] = useState<ViewerSurfaceSnapshot | null>(null);
  const onPictureStateRef = useRef(onPictureState);
  onPictureStateRef.current = onPictureState;
  useLayoutEffect(
    () => () => {
      setFrame(null);
      setPictureSnapshot(null);
      presentedFrameRef.current = null;
    },
    [sessionId, activeSurfaceId, pictureSource, pictureKey],
  );

  useLayoutEffect(() => {
    if (!pictureSource) onPictureStateRef.current?.(null);
  }, [pictureSource]);

  const [presentedSurfaceId, setPresentedSurfaceId] = useState<string | null>(null);
  const presentedFrameRef = useRef<BrowserFrameView | null>(null);
  const pictureLive = viewerPictureStatus(pictureSnapshot)?.state === "live";
  // A hidden or covered page takes no input. Keys never wait on a picture.
  const keyboardReady = canInput && visible && !occluded;
  // A pointer aims at a picture, so it waits for one from the current subscription: a stale
  // picture may no longer show what is under it.
  const viewportCanInput =
    keyboardReady && presentedSurfaceId === activeSurfaceId && frame !== null && pictureLive;
  const canInputRef = useRef(viewportCanInput);
  canInputRef.current = viewportCanInput;
  useImperativeHandle(keyboardRef, () => ({ focus: () => textInputRef.current?.focus() }), []);
  const [presentedGeometry, setPresentedGeometry] = useState<BrowserFrameView | null>(null);
  const framePresentedRef = useRef(onFramePresented);
  framePresentedRef.current = onFramePresented;
  const markFramePresented = useCallback((presentedFrame: BrowserFrameView) => {
    presentedFrameRef.current = presentedFrame;
    setPresentedSurfaceId(presentedFrame.header.surfaceId);
    setPresentedGeometry((previous) =>
      sameBrowserFrameGeometry(previous, presentedFrame) ? previous : presentedFrame,
    );
    framePresentedRef.current?.(presentedFrame);
  }, []);
  const handlePicture = useCallback(
    (snapshot: ViewerSurfaceSnapshot, nextFrame: BrowserFrameView | null) => {
      setPictureSnapshot(snapshot);
      onPictureStateRef.current?.(snapshot);
      setFrame((previous) =>
        sameBrowserFrameGeometry(previous, nextFrame) ? previous : nextFrame,
      );
      if (nextFrame) {
        markFramePresented(nextFrame);
      }
    },
    [markFramePresented],
  );
  const [cursor, setCursor] =
    useState<import("@opensteer/protocol/browser").BrowserCursor>("default");
  const cursorSequence = useRef(0);
  const cursorPoint = useRef<BrowserFramePoint | null>(null);
  const resetCursor = useCallback(
    (leave = true) => {
      if (cursorPoint.current === null) return;
      cursorSequence.current++;
      setCursor("default");
      if (leave) {
        cursorPoint.current = null;
        if (activeSurfaceId && frames.cursor) {
          try {
            onCommandRef.current({ type: "cursor.reset", surfaceId: activeSurfaceId });
          } catch {
            /* Departure owns remote cleanup. */
          }
        }
      }
    },
    [activeSurfaceId, frames.cursor],
  );
  const resetCursorRef = useRef(resetCursor);
  resetCursorRef.current = resetCursor;
  useLayoutEffect(() => {
    resetCursor();
    if (!activeSurfaceId || !frames.cursor || !viewportCanInput) return;
    // Pushed, never polled: the page's engine answers each move, the end of each press, key and
    // wheel turn, and (Electron) its own cursor changes. A hint stands until the next one, which
    // is "default" whenever the page can no longer say (it navigated, another actor moved).
    const unsubscribe = frames.cursor.subscribe(sessionId, activeSurfaceId, (hint) => {
      const point = cursorPoint.current;
      if (
        !canInputRef.current ||
        !point ||
        hint.cursorSequence !== cursorSequence.current ||
        hint.documentId !== documentId ||
        hint.geometryRevision !== (point.geometryRevision ?? 0) ||
        hint.captureRevision !== (point.captureRevision ?? 0)
      )
        return;
      setCursor(hint.cursor);
    });
    return () => {
      unsubscribe();
      resetCursor();
    };
  }, [
    activeSurfaceId,
    documentId,
    frames.cursor,
    live,
    sessionId,
    viewportCanInput,
    stageSize?.height,
    stageSize?.width,
    presentedGeometry?.header.geometryRevision,
    presentedGeometry?.header.capture?.revision,
    resetCursor,
  ]);

  const pendingMove = useRef<
    | (BrowserFramePoint & {
        cursorSequence?: number;
        modifiers: ReturnType<typeof keyboardModifiers>;
        buttons: number;
      })
    | null
  >(null);
  const animationFrame = useRef<number | null>(null);
  const pendingWheel = useRef<{
    readonly deltaMode: number;
    readonly modifiersKey: string;
    command: Extract<BrowserCommand, { type: "input.wheel" }>;
  } | null>(null);
  const wheelAnimationFrame = useRef<number | null>(null);
  const pressedButton = useRef<"left" | "middle" | "right" | null>(null);
  const pointerPress = useRef<{ id: number; x: number; y: number; clickCount: number } | null>(
    null,
  );
  const lastPointerPoint = useRef<BrowserFramePoint | null>(null);
  const clickTracker = useRef<{ count: number; time: number; x: number; y: number } | null>(null);
  const fingers = useRef(new Map<number, { x: number; y: number }>());
  const [transform, setTransform] = useState({ scale: 1, x: 0, y: 0 });
  const transformRef = useRef(transform);
  const applyTransformStyle = useCallback(
    (next: { scale: number; x: number; y: number }) => {
      transformRef.current = next;
      const node = viewportRef.current;
      if (!node) return;
      node.style.setProperty("--browser-touch-scale", String(next.scale));
      node.style.setProperty("--browser-touch-x", `${next.x}px`);
      node.style.setProperty("--browser-touch-y", `${next.y}px`);
    },
    [viewportRef],
  );
  const endPinch = useCallback(() => {
    if (!pinch.current) return;
    pinch.current = null;
    const next = transformRef.current;
    setTransform((previous) =>
      previous.scale === next.scale && previous.x === next.x && previous.y === next.y
        ? previous
        : next,
    );
  }, []);
  const pinch = useRef<{
    distance: number;
    x: number;
    y: number;
    transform: { scale: number; x: number; y: number };
  } | null>(null);
  const fingerId = useRef<number | null>(null);
  const [dragSelect, setDragSelect] = useState(false);
  const dragSelectRef = useRef(dragSelect);
  dragSelectRef.current = dragSelect;
  const [contact, setContact] = useState<{ x: number; y: number } | null>(null);
  const touchTapRef = useRef(onTouchTap);
  touchTapRef.current = onTouchTap;
  const onCommandRef = useRef(onCommand);
  onCommandRef.current = onCommand;
  const editing = useMemo(
    () =>
      frames.editing ??
      new BrowserEditingStore((_session, _surface, command) => onCommandRef.current(command)),
    [frames.editing],
  );
  useEffect(
    () => () => {
      if (!frames.editing) editing.dispose();
    },
    [editing, frames.editing],
  );
  const editingTarget = useMemo(
    () => (activeSurfaceId ? editing.target(sessionId, activeSurfaceId) : null),
    [editing, sessionId, activeSurfaceId],
  );
  const editingState = useSyncExternalStore<BrowserEditingState | null>(
    editingTarget?.subscribe ?? noEditingSubscription,
    editingTarget?.get ?? noEditingState,
    noEditingState,
  );
  const legacyContext = useMemo<EditingContext>(
    () => ({ contextId: crypto.randomUUID(), field: null, caret: null }),
    [sessionId, activeSurfaceId],
  );
  const editingContext = editingState?.negotiated ? editingState.context : legacyContext;
  const localStage = stageBox
    ? { left: 0, top: 0, width: stageBox.width, height: stageBox.height }
    : null;
  const unscaledCaret =
    localStage &&
    editingContext?.caret &&
    (editingState?.geometryRevision === undefined ||
      editingState.geometryRevision === presentedGeometry?.header.geometryRevision)
      ? mappedBrowserCaret(localStage, presentedGeometry, editingContext.caret)
      : null;
  const menu = keyboardReady ? editingState?.menu : null;
  const unscaledMenuPoint =
    menu &&
    localStage &&
    (menu.geometryRevision === undefined ||
      menu.geometryRevision === presentedGeometry?.header.geometryRevision)
      ? mappedBrowserCaret(localStage, presentedGeometry, { x: menu.x, y: menu.y, height: 0 })
      : null;
  const scaledCaret = (point: { left: number; top: number; height: number } | null) =>
    point && {
      left: point.left * transform.scale + transform.x,
      top: point.top * transform.scale + transform.y,
      height: point.height * transform.scale,
    };
  const caret = scaledCaret(unscaledCaret);
  const menuPoint = scaledCaret(unscaledMenuPoint);
  // The chooser is drawn while its field's box is known in the picture shown.
  const autofill = keyboardReady ? (editingState?.autofill ?? null) : null;
  const needsStageRect = Boolean(editingContext?.caret || menu || autofill || contact);
  useLayoutEffect(() => {
    if (!needsStageRect) return;
    const rect = viewportRef.current?.getBoundingClientRect();
    if (!rect) return;
    setStageBox((previous) =>
      previous &&
      previous.left === rect.left &&
      previous.top === rect.top &&
      previous.width === rect.width &&
      previous.height === rect.height
        ? previous
        : { left: rect.left, top: rect.top, width: rect.width, height: rect.height },
    );
  }, [needsStageRect, menu, editingContext?.caret, autofill, contact, viewportRef]);
  const unscaledField =
    autofill &&
    localStage &&
    autofill.offer.geometryRevision === presentedGeometry?.header.geometryRevision
      ? mappedBrowserBox(localStage, presentedGeometry, autofill.offer.anchor)
      : null;
  const autofillField = unscaledField && {
    left: unscaledField.left * transform.scale + transform.x,
    top: unscaledField.top * transform.scale + transform.y,
    width: unscaledField.width * transform.scale,
    height: unscaledField.height * transform.scale,
  };
  const autofillShown =
    autofill && autofillField && autofill.open && autofill.pending === null ? autofill : null;
  const autofillShownRef = useRef(autofillShown);
  autofillShownRef.current = autofillShown;
  const autofillListId = useId();
  useAutofillResultNotice(editingTarget);
  const autofillKeyDown = useCallback(
    (event: KeyboardEvent) => {
      const shown = autofillShownRef.current;
      return (
        !!shown &&
        !!editingTarget &&
        autofillKey(editingTarget, shown, {
          key: event.key,
          alt: event.altKey,
          ctrl: event.ctrlKey,
          meta: event.metaKey,
          shift: event.shiftKey,
        })
      );
    },
    [editingTarget],
  );
  const dismissMenu = useCallback(() => {
    editingTarget?.dismissMenu();
    textInputRef.current?.focus();
  }, [editingTarget]);
  function menuAction(action: StreamedMenuAction) {
    if (action === "copy" || action === "cut") {
      // PH5: made for the field the menu was opened in, and refused in any other.
      const contextId = editingTarget?.get().menuContext;
      if (contextId) textInputRef.current?.perform({ kind: action, contextId });
    } else if (action === "paste") {
      // PH3: made for the field the menu was opened in, and refused in any other.
      const contextId = editingTarget?.get().menuContext;
      if (contextId) textInputRef.current?.pasteFromMenu(contextId);
    } else if (action === "select-all") {
      // CZ3: made for the field the menu was opened in, and refused in any other.
      const contextId = editingTarget?.get().menuContext;
      if (contextId)
        textInputRef.current?.perform({ kind: "command", command: "selectAll", contextId });
    } else if (action === "copy-link" && menu?.linkUrl)
      textInputRef.current?.copyText(menu.linkUrl);
    else if (action === "open-link" && menu?.linkUrl) onOpenLink(menu.linkUrl);
    dismissMenu();
  }

  const discardMove = useCallback(() => {
    if (animationFrame.current !== null) cancelAnimationFrame(animationFrame.current);
    animationFrame.current = null;
    pendingMove.current = null;
  }, []);
  const flushMove = useCallback(() => {
    if (animationFrame.current !== null) cancelAnimationFrame(animationFrame.current);
    animationFrame.current = null;
    const point = pendingMove.current;
    pendingMove.current = null;
    if (!point || !canInputRef.current) return false;
    onCommandRef.current({ action: "move", button: "none", ...point, type: "input.pointer" });
    return true;
  }, []);
  const flushWheel = useCallback(() => {
    if (wheelAnimationFrame.current !== null) cancelAnimationFrame(wheelAnimationFrame.current);
    wheelAnimationFrame.current = null;
    const queued = pendingWheel.current;
    pendingWheel.current = null;
    if (!queued || !canInputRef.current) return false;
    sendWheel(onCommandRef.current, queued.command);
    return true;
  }, []);
  const discardWheel = useCallback(() => {
    if (wheelAnimationFrame.current !== null) cancelAnimationFrame(wheelAnimationFrame.current);
    wheelAnimationFrame.current = null;
    pendingWheel.current = null;
  }, []);
  const touchGesture = useMemo(() => {
    const send = (command: BrowserCommand) => {
      try {
        return onCommandRef.current(command) !== false;
      } catch {
        return false;
      }
    };
    return createBrowserTouchGesture<BrowserFramePoint>({
      platform: /Android/i.test(navigator.userAgent) ? "android" : "ios",
      usable: () => canInputRef.current && eligibilityRef.current.live && !document.hidden,
      pointer: (point, action, button) =>
        send({
          ...point,
          type: "input.pointer",
          action,
          button,
          buttons: action === "up" ? 0 : button === "right" ? 2 : 1,
          clickCount: 1,
          modifiers: [],
        }),
      wheel: (point, deltaX, deltaY) =>
        send({ ...point, type: "input.wheel", deltaX, deltaY, modifiers: [] }),
      cancelPointer: (point) => {
        discardMove();
        resetCursorRef.current();
        clickTracker.current = null;
        send({ type: "input.cancel", surfaceId: point.surfaceId });
      },
      contact: setContact,
      onTap: () => {
        textInputRef.current?.activate();
        textInputRef.current?.focus(true);
        touchTapRef.current?.();
      },
      onDragEnd: () => setDragSelect(false),
    });
  }, [discardMove]);
  // A sharper raster at the same page geometry preserves the current pinch and gesture.
  const frameGeometry = frame?.header;
  useLayoutEffect(() => {
    touchGesture.cancel();
    if (!live || !visible || occluded || !canInput) {
      fingers.current.clear();
      fingerId.current = null;
      touchGesture.contacts(0);
    }
    setDragSelect(false);
    applyTransformStyle({ scale: 1, x: 0, y: 0 });
    setTransform((previous) =>
      previous.scale === 1 && previous.x === 0 && previous.y === 0
        ? previous
        : { scale: 1, x: 0, y: 0 },
    );
    pinch.current = null;
    editingTarget?.dismissMenu();
  }, [
    activeSurfaceId,
    sessionId,
    live,
    visible,
    occluded,
    canInput,
    applyTransformStyle,
    inputEpoch,
    frameGeometry?.geometryRevision,
    frameGeometry?.capture?.revision,
    frameGeometry?.capture?.width,
    frameGeometry?.capture?.height,
    frameGeometry?.viewportWidth,
    frameGeometry?.viewportHeight,
    stageSize,
    touchGesture,
    editingTarget,
  ]);
  useEffect(() => () => touchGesture.cancel(), [touchGesture]);

  useLayoutEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport) return;
    const phase = (): LayoutPhase => layout?.get() ?? "settled";
    const canFollow = () => {
      const { live, visible, phoneLayout, sizeOwner } = eligibilityRef.current;
      return live && visible && !phoneLayout && sizeOwner !== "other" && browserViewportFocused();
    };
    const announcer = createBrowserViewportAnnouncer(
      (surfaceId, size) => {
        if (!canFollow() || surfaceId !== activeSurfaceRef.current) return false;
        flushMove();
        flushWheel();
        return onCommandRef.current({ ...size, surfaceId, type: "viewport.follow" }) !== false;
      },
      () => pressedButton.current !== null,
      (pending) => setFollowPending(pending),
    );
    let measuredRect = "";
    const measure = () => {
      const rect = viewport.getBoundingClientRect();
      const key = `${rect.x}:${rect.y}:${rect.width}:${rect.height}:${phase()}`;
      if (key !== measuredRect) {
        discardMove();
        resetCursorRef.current();
        touchGesture.cancel();
        measuredRect = key;
      }
      const { phoneLayout, sizeOwner } = eligibilityRef.current;
      const size = browserTargetViewport(rect, phoneLayout);
      const now = phase();
      // While the place's size is still moving the picture is only scaled;
      // nothing re-renders for each frame of it.
      if (now === "settled") {
        setStageSize((previous) => (sameBrowserViewportSize(size, previous) ? previous : size));
        setStageBox((previous) =>
          previous &&
          previous.left === rect.left &&
          previous.top === rect.top &&
          previous.width === rect.width &&
          previous.height === rect.height
            ? previous
            : { left: rect.left, top: rect.top, width: rect.width, height: rect.height },
        );
      }
      announcer.observe(activeSurfaceRef.current, size, canFollow(), now, sizeOwner);
    };
    measureRef.current = measure;
    const stopResize = observeResize([viewport], measure);
    // Settled, the size is read once the layout that settled it has been laid out.
    let settleFrame: number | null = null;
    const stopPhase =
      layout?.subscribe(() => {
        if (settleFrame !== null) cancelAnimationFrame(settleFrame);
        if (phase() !== "settled") {
          settleFrame = null;
          measure();
          return;
        }
        measure();
        settleFrame = requestAnimationFrame(() => {
          settleFrame = null;
          measure();
        });
      }) ?? (() => undefined);
    document.addEventListener("visibilitychange", measure);
    window.addEventListener("focus", measure);
    window.addEventListener("blur", measure);
    measure();
    return () => {
      stopResize();
      stopPhase();
      if (settleFrame !== null) cancelAnimationFrame(settleFrame);
      document.removeEventListener("visibilitychange", measure);
      window.removeEventListener("focus", measure);
      window.removeEventListener("blur", measure);
      announcer.dispose();
      measureRef.current = null;
    };
  }, [layout, sessionId, viewportRef]);

  useLayoutEffect(() => {
    measureRef.current?.();
  }, [activeSurfaceId, phoneLayout, live, sizeOwner, visible]);

  const frameWidth = frame?.header.viewportWidth ?? null;
  const frameHeight = frame?.header.viewportHeight ?? null;
  useLayoutEffect(() => {
    if (sizeOwner === "other") {
      fitAvailableRef.current?.(true);
      return;
    }
    const mismatched =
      stageSize !== null &&
      frameWidth !== null &&
      (frameWidth !== stageSize.width || frameHeight !== stageSize.height);
    if (!mismatched) {
      fitAvailableRef.current?.(false);
      return;
    }
    if (phoneLayout || !pageFollowsView) {
      fitAvailableRef.current?.(true);
      return;
    }
    // Suppress Fit while a viewport.follow announcement is still pending (mid-drag,
    // resize/micro-jitter debounce, or pointer-press hold); start the fallback grace
    // period only after the follow command has actually been sent.
    if (followPending) {
      fitAvailableRef.current?.(false);
      return;
    }
    // A view that sizes the page to itself shows another size only until its
    // own size lands. One that stays is someone else's: a phone's Fit, another
    // window's view or a page under a dialog, which Fit takes back.
    const settle = setTimeout(() => fitAvailableRef.current?.(true), followSettleMs);
    return () => clearTimeout(settle);
  }, [followPending, frameHeight, frameWidth, pageFollowsView, phoneLayout, sizeOwner, stageSize]);

  // A picture kept through a pause or reconnect stays drawn but is not the current
  // subscription's: pointers wait until one that is has been decoded.
  useEffect(() => {
    if (!frame || !live) {
      presentedFrameRef.current = null;
      setPresentedSurfaceId(null);
    } else if (pictureLive) {
      presentedFrameRef.current = frame;
      setPresentedSurfaceId(frame.header.surfaceId);
    }
  }, [frame, live, pictureLive]);

  useEffect(
    () => () => {
      if (animationFrame.current !== null) cancelAnimationFrame(animationFrame.current);
      if (wheelAnimationFrame.current !== null) cancelAnimationFrame(wheelAnimationFrame.current);
    },
    [],
  );

  // React registers wheel listeners passively, which silently disables
  // preventDefault — the panel behind the page would scroll too. A DOM
  // non-passive listener keeps every wheel gesture on the page.
  useEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport) return;
    const handleWheel = (event: globalThis.WheelEvent) => {
      if (!canInputRef.current) return;
      const rect = viewport.getBoundingClientRect();
      const view = transformRef.current;
      const point = normalizedBrowserFramePoint(
        rect,
        presentedFrameRef.current,
        rect.left + (event.clientX - rect.left - view.x) / view.scale,
        rect.top + (event.clientY - rect.top - view.y) / view.scale,
        false,
      );
      if (!point) return;
      event.preventDefault();
      resetCursorRef.current(false);
      touchGesture.cancel();
      flushMove();
      const deltaX =
        event.deltaX *
        (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? point.viewportWidth : 1);
      const deltaY =
        event.deltaY *
        (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? point.viewportHeight : 1);
      const modifiers = keyboardModifiers(event);
      const modifiersKey = modifiers.join(",");
      const command: Extract<BrowserCommand, { type: "input.wheel" }> = {
        deltaX,
        deltaY,
        modifiers,
        ...point,
        type: "input.wheel",
      };
      if (!Number.isFinite(deltaX) || !Number.isFinite(deltaY) || modifiers.includes("control")) {
        flushWheel();
        sendWheel(onCommandRef.current, command);
        return;
      }
      const queued = pendingWheel.current;
      if (
        queued &&
        canMergeQueuedWheel(queued, {
          deltaMode: event.deltaMode,
          modifiersKey,
          command,
        })
      ) {
        queued.command = {
          ...queued.command,
          deltaX: queued.command.deltaX + deltaX,
          deltaY: queued.command.deltaY + deltaY,
        };
        return;
      }
      if (queued) flushWheel();
      if (wheelAnimationFrame.current === null) {
        sendWheel(onCommandRef.current, command);
        scheduleMotionFrame(wheelAnimationFrame, flushWheel);
        return;
      }
      pendingWheel.current = {
        deltaMode: event.deltaMode,
        modifiersKey,
        command,
      };
    };
    viewport.addEventListener("wheel", handleWheel, { passive: false });
    return () => viewport.removeEventListener("wheel", handleWheel);
  }, []);

  const cancelInput = useCallback(
    (surfaceId: BrowserTabSummary["id"] | null, send = onCommandRef.current) => {
      discardMove();
      discardWheel();
      pressedButton.current = null;
      pointerPress.current = null;
      lastPointerPoint.current = null;
      touchGesture.cancel();
      fingers.current.clear();
      fingerId.current = null;
      touchGesture.contacts(0);
      endPinch();
      resetCursor();
      clickTracker.current = null;
      if (surfaceId) send({ type: "input.cancel", surfaceId });
    },
    [discardMove, discardWheel, endPinch, resetCursor, touchGesture],
  );
  const wire = useMemo(
    () =>
      editingTarget
        ? {
            send: (operation: EditingOperation) => {
              flushMove();
              flushWheel();
              return editingTarget.send(operation);
            },
            subscribeClipboard: editingTarget.activate,
          }
        : null,
    [editingTarget, flushMove, flushWheel],
  );
  useEffect(() => {
    const cancel = () => {
      try {
        cancelInput(activeSurfaceId, onCommandRef.current);
      } catch {
        /* Socket departure owns cleanup when this view is already detached. */
      }
    };
    const visibility = () => {
      if (document.hidden) cancel();
    };
    window.addEventListener("blur", cancel);
    document.addEventListener("visibilitychange", visibility);
    return () => {
      window.removeEventListener("blur", cancel);
      document.removeEventListener("visibilitychange", visibility);
      cancel();
    };
  }, [activeSurfaceId, sessionId, cancelInput]);

  function normalizedPointer(
    event: PointerEvent<HTMLDivElement>,
    clampOutside: boolean,
  ): BrowserFramePoint | null {
    const rect = event.currentTarget.getBoundingClientRect();
    const view = transformRef.current;
    return normalizedBrowserFramePoint(
      rect,
      presentedFrameRef.current,
      rect.left + (event.clientX - rect.left - view.x) / view.scale,
      rect.top + (event.clientY - rect.top - view.y) / view.scale,
      clampOutside,
    );
  }

  function pointerButton(button: number): "left" | "middle" | "right" | null {
    if (button === 0) return "left";
    if (button === 1) return "middle";
    if (button === 2) return "right";
    return null;
  }

  /** Chromium selects a word/line only when the click count says so. */
  function trackClickCount(event: PointerEvent<HTMLDivElement>): number {
    const now = performance.now();
    const previous = clickTracker.current;
    const chained =
      previous !== null &&
      now - previous.time < 500 &&
      Math.abs(event.clientX - previous.x) < 6 &&
      Math.abs(event.clientY - previous.y) < 6;
    const count = chained ? Math.min(3, previous.count + 1) : 1;
    clickTracker.current = { count, time: now, x: event.clientX, y: event.clientY };
    return count;
  }

  function pointerDown(event: PointerEvent<HTMLDivElement>) {
    flushMove();
    flushWheel();
    if (event.pointerType === "touch") {
      resetCursor();
      discardMove();
      clickTracker.current = null;
      fingers.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
      touchGesture.contacts(fingers.current.size);
      event.currentTarget.setPointerCapture(event.pointerId);
      if (fingers.current.size > 1) {
        fingerId.current = null;
        endPinch();
        const [first, second] = fingers.current.values();
        if (fingers.current.size === 2 && first && second) {
          const rect = event.currentTarget.getBoundingClientRect();
          pinch.current = {
            distance: Math.max(1, Math.hypot(first.x - second.x, first.y - second.y)),
            x: (first.x + second.x) / 2 - rect.left,
            y: (first.y + second.y) / 2 - rect.top,
            transform: transformRef.current,
          };
        }
        event.preventDefault();
        return;
      }
      touchGesture.cancel();
      if (!canInputRef.current) return;
      const point = normalizedPointer(event, false);
      const frame = presentedFrameRef.current;
      if (!point || !frame) return;
      event.preventDefault();
      editingTarget?.dismissMenu();
      editingTarget?.dismissAutofill();
      textInputRef.current?.pointerDown();
      fingerId.current = event.pointerId;
      const rect = browserPictureContentRect(
        event.currentTarget.getBoundingClientRect(),
        frame.header,
      );
      if (!rect) return;
      touchGesture.start({
        timeStamp: event.timeStamp,
        point,
        x: event.clientX,
        y: event.clientY,
        drag: dragSelectRef.current,
        scale:
          (frame.header.capture?.width ?? point.viewportWidth) /
          rect.width /
          transformRef.current.scale,
      });
      return;
    }
    touchGesture.cancel();
    if (!canInputRef.current) return;
    const button = pointerButton(event.button);
    if (!button) return;
    const point = normalizedPointer(event, false);
    if (!point) return;
    event.preventDefault();
    editingTarget?.dismissMenu();
    editingTarget?.dismissAutofill();
    textInputRef.current?.pointerDown();
    textInputRef.current?.focus(event.pointerType === "pen");
    event.currentTarget.setPointerCapture(event.pointerId);
    pressedButton.current = button;
    lastPointerPoint.current = point;
    cursorPoint.current = point;
    ++cursorSequence.current;
    const clickCount = button === "left" ? trackClickCount(event) : 1;
    pointerPress.current = { id: event.pointerId, x: event.clientX, y: event.clientY, clickCount };
    onCommand({
      action: "down",
      ...(frames.cursor ? { cursorSequence: cursorSequence.current } : {}),
      modifiers: keyboardModifiers(event),
      buttons: event.buttons,
      button,
      clickCount,
      ...point,
      type: "input.pointer",
    });
  }

  function pointerMove(event: PointerEvent<HTMLDivElement>) {
    if (!canInputRef.current) return;
    if (event.pointerType === "touch") {
      if (!fingers.current.has(event.pointerId)) return;
      fingers.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
      const start = pinch.current;
      const [first, second] = fingers.current.values();
      if (start && fingers.current.size === 2 && first && second) {
        const rect = event.currentTarget.getBoundingClientRect();
        const scale = Math.max(
          1,
          Math.min(
            4,
            (start.transform.scale * Math.hypot(first.x - second.x, first.y - second.y)) /
              start.distance,
          ),
        );
        const x =
          (first.x + second.x) / 2 -
          rect.left -
          ((start.x - start.transform.x) * scale) / start.transform.scale;
        const y =
          (first.y + second.y) / 2 -
          rect.top -
          ((start.y - start.transform.y) * scale) / start.transform.scale;
        const next = {
          scale,
          x: Math.max(rect.width * (1 - scale), Math.min(0, x)),
          y: Math.max(rect.height * (1 - scale), Math.min(0, y)),
        };
        applyTransformStyle(next);
        event.preventDefault();
        return;
      }
      if (fingerId.current === event.pointerId && fingers.current.size === 1) {
        const point = normalizedPointer(event, true);
        if (point)
          touchGesture.move({
            timeStamp: event.timeStamp,
            point,
            x: event.clientX,
            y: event.clientY,
          });
      }
      return;
    }
    // Only one class can have trailing input. A class change drains it first.
    flushWheel();
    const press = pointerPress.current;
    if (press && (Math.abs(event.clientX - press.x) >= 6 || Math.abs(event.clientY - press.y) >= 6))
      clickTracker.current = null;
    const point = normalizedPointer(event, pressedButton.current !== null);
    if (!point) resetCursor();
    else {
      cursorPoint.current = point;
      ++cursorSequence.current;
    }
    if (!point && !pressedButton.current) {
      pointerLeave();
      return;
    }
    pendingMove.current = point
      ? {
          ...point,
          ...(frames.cursor ? { cursorSequence: cursorSequence.current } : {}),
          modifiers: keyboardModifiers(event),
          buttons: event.buttons,
        }
      : null;
    if (pendingMove.current) lastPointerPoint.current = pendingMove.current;
    if (!pendingMove.current || animationFrame.current !== null) return;
    flushMove();
    scheduleMotionFrame(animationFrame, flushMove);
  }

  function pointerUp(event: PointerEvent<HTMLDivElement>) {
    flushMove();
    flushWheel();
    if (event.pointerType === "touch") {
      if (fingerId.current === event.pointerId) touchGesture.release();
      fingers.current.delete(event.pointerId);
      endPinch();
      touchGesture.contacts(fingers.current.size);
      if (fingers.current.size === 0) fingerId.current = null;
      event.preventDefault();
      return;
    }
    if (!canInputRef.current) return;
    const button = pressedButton.current;
    const press = pointerPress.current;
    if (!button || !press || press.id !== event.pointerId) return;
    const point = normalizedPointer(event, true);
    if (!point) return;
    event.preventDefault();
    pressedButton.current = null;
    lastPointerPoint.current = point;
    const clickCount = press.clickCount;
    pointerPress.current = null;
    if (button === "left") textInputRef.current?.activate();
    onCommand({
      action: "up",
      modifiers: keyboardModifiers(event),
      buttons: event.buttons,
      button,
      clickCount,
      ...point,
      type: "input.pointer",
    });
    if (!normalizedPointer(event, false)) pointerLeave();
    measureRef.current?.();
  }

  function pointerCancel(event: PointerEvent<HTMLDivElement>) {
    resetCursor();
    if (event.pointerType === "touch") {
      discardMove();
      touchGesture.cancel();
      fingers.current.delete(event.pointerId);
      endPinch();
      touchGesture.contacts(fingers.current.size);
      fingerId.current = null;
      clickTracker.current = null;
      return;
    }
    if (pointerPress.current?.id !== event.pointerId) return;
    cancelInput(lastPointerPoint.current?.surfaceId ?? activeSurfaceId);
    measureRef.current?.();
  }

  function pointerLeave() {
    resetCursor();
    if (pressedButton.current || fingers.current.size > 0) return;
    discardMove();
    flushWheel();
    const point = lastPointerPoint.current;
    lastPointerPoint.current = null;
    if (point && canInputRef.current)
      onCommand({
        ...point,
        type: "input.pointer",
        action: "leave",
        button: "none",
        modifiers: [],
      });
  }

  return (
    <div className="browser-touch-view">
      <div className={`browser-touch-tools${phoneLayout ? " is-phone" : ""}`}>
        <button
          type="button"
          disabled={!viewportCanInput}
          aria-pressed={dragSelect}
          onClick={() => {
            touchGesture.cancel();
            setDragSelect(!dragSelect);
          }}
        >
          {dragSelect ? "Done selecting" : "Drag/select"}
        </button>
        {dragSelect ? <span>Drag once to select or move content</span> : null}
      </div>
      <div
        aria-label="Live browser page"
        className="browser-canvas browser-frame"
        style={
          {
            cursor: viewportCanInput ? cursor : "default",
          } as CSSProperties
        }
        data-live-page=""
        onBlur={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget)) {
            cancelInput(activeSurfaceId);
            editingTarget?.dismissAutofill();
          }
        }}
        onContextMenu={(event) => event.preventDefault()}
        onPointerDown={pointerDown}
        onPointerCancel={pointerCancel}
        onLostPointerCapture={(event) => {
          if (fingers.current.has(event.pointerId) || pointerPress.current?.id === event.pointerId)
            pointerCancel(event);
        }}
        onPointerLeave={pointerLeave}
        onPointerMove={pointerMove}
        onPointerUp={pointerUp}
        ref={viewportRef}
        /* Only a surface that actually forwards keystrokes to the remote page
         claims the application role — that is the case the role exists for.
         When the page cannot take input the surface is inert pixels, so it
         stays an ordinary labelled region and browse mode keeps working. */
        role={keyboardReady ? "application" : undefined}
        tabIndex={-1}
      >
        {wire && editingState ? (
          <RemoteEditingProxy
            abilities={editingState.abilities}
            caret={caret}
            context={editingContext}
            enabled={keyboardReady}
            key={`${sessionId}:${activeSurfaceId}`}
            label="Browser keyboard input"
            listbox={
              autofillShown
                ? {
                    id: autofillListId,
                    active: autofillOptionId(autofillListId, autofillShown.highlighted),
                  }
                : null
            }
            onKey={autofillKeyDown}
            onLeave={onLeave}
            ref={textInputRef}
            wire={wire}
          />
        ) : null}
        {menu && menuPoint ? (
          <StreamedContextMenu
            basicInput={editingState?.input === "basic"}
            editable={menu.editable}
            selection={menu.selection && !editingContext?.field?.sensitive}
            left={Math.max(
              0,
              Math.min(menuPoint.left, (localStage?.width ?? menuPoint.left + 200) - 200),
            )}
            top={Math.max(
              0,
              Math.min(menuPoint.top, (localStage?.height ?? menuPoint.top + 220) - 220),
            )}
            linkUrl={menu.linkUrl}
            onAction={menuAction}
            onDismiss={dismissMenu}
          />
        ) : null}
        {autofill && autofillField && localStage && editingTarget ? (
          <StreamedAutofill
            autofill={autofill}
            field={autofillField}
            listId={autofillListId}
            onChoose={editingTarget.fillAutofill}
            view={localStage}
          />
        ) : null}
        {contact ? (
          <div
            aria-hidden="true"
            className="browser-touch-contact"
            style={{
              left: contact.x - (stageBox?.left ?? 0) - 12,
              top: contact.y - (stageBox?.top ?? 0) - 12,
            }}
          />
        ) : null}
        <BrowserCropCue />
        {pictureSource && activeSurfaceId ? (
          <MediaStreamCanvas
            ariaLabel="Live browser page"
            followsStage={pageFollowsView && !phoneLayout && sizeOwner !== "other"}
            foreground={visible}
            key={pictureKey}
            mediaViewer={pictureSource}
            mode="control"
            onState={handlePicture}
            role="img"
            stagePresentation
            target={{ kind: "browser", sessionId, surfaceId: activeSurfaceId }}
            zoomScale={transform.scale}
          />
        ) : null}
        {stageSize ? openingStill : null}
        {cover}
      </div>
    </div>
  );
}

export interface BrowserViewportSize {
  readonly height: number;
  readonly width: number;
}

interface BrowserViewportRect {
  readonly height: number;
  readonly width: number;
}

/** Browser geometry is expressed in integer CSS pixels. DPR belongs to Runtime. */
export function browserViewportSize(rect: BrowserViewportRect | null): BrowserViewportSize | null {
  if (!rect || !Number.isFinite(rect.width) || !Number.isFinite(rect.height)) return null;
  const width = Math.round(rect.width);
  const height = Math.round(rect.height);
  return browserViewportFits(width, height) ? { height, width } : null;
}

/**
 * Narrower than this, a page keeps this layout width and is scaled to fit the
 * middle, as a browser's page beside its side panel stops reflowing: a
 * tablet-wide layout reads better small than a phone layout reads large.
 */
export const browserLayoutFloor = 768;

/**
 * The size a page is given for a stage of `rect` CSS pixels. On a desktop the
 * page fills the stage, keeping at least the floor's layout width and a
 * height that, scaled by the same factor, fills the stage's height. A phone
 * gives its physical stage: it never follows on its own and Fit says so.
 * At a ratio past the frame limits the height stops there and the picture is
 * letterboxed, rather than asking for geometry no runtime accepts.
 */
export function browserTargetViewport(
  rect: BrowserViewportRect | null,
  phone: boolean,
): BrowserViewportSize | null {
  if (phone) return browserViewportSize(rect);
  if (
    !rect ||
    !Number.isFinite(rect.width) ||
    !Number.isFinite(rect.height) ||
    rect.width <= 0 ||
    rect.height <= 0
  )
    return null;
  const width = Math.max(browserLayoutFloor, Math.round(rect.width));
  const scale = Math.min(1, rect.width / width);
  let height = Math.round(rect.height / scale);
  while (height > 1 && !browserViewportFits(width, height)) height = Math.floor(height * 0.9);
  return browserViewportFits(width, height) ? { height, width } : null;
}

/** Trailing quiet window before committing a settled OS window resize. */
const viewportResizeSettleMs = 180;
/** Longer quiet window for 1-2 CSS px micro-jitter so transient bounces drop while exact final sizes still commit. */
const viewportMicroJitterSettleMs = 600;
/** Threshold (in CSS px) treated as micro-jitter when already sized. */
const viewportMicroJitterPx = 2;

/**
 * Follows the latest stage size cleanly without mid-drag encoder storms:
 * - Initial open, tab switch, or reclaimed ownership announces immediately (0 ms).
 * - While the workspace dock/divider is dragging or settling, the picture scales locally
 *   with zero intermediate `viewport.follow` churn, then commits the exact size on `settled`
 *   (and retains that exact-commit obligation if a pointer press defers delivery).
 * - Outside workspace layout transitions (e.g. OS window resize), rapid size ticks coalesce
 *   behind a trailing quiet timer (`viewportResizeSettleMs`) and 1-2 px layout jitter waits
 *   for a longer quiet window (`viewportMicroJitterSettleMs`), always committing the exact
 *   final integer size once motion stops.
 * - A size waits while the person holds a press on the page so a focusing click never shifts
 *   the page underneath it.
 */
export function createBrowserViewportAnnouncer(
  send: (surfaceId: BrowserTabSummary["id"], size: BrowserViewportSize) => boolean | void,
  held: () => boolean,
  onPendingChange?: (pending: boolean) => void,
) {
  let follows = false;
  let surfaceId: BrowserTabSummary["id"] | null = null;
  let latest: BrowserViewportSize | null = null;
  let lastSent: BrowserViewportSize | null = null;
  let pendingExactCommit = false;
  let pendingFollow = false;
  let sizeOwner: BrowserSizeOwner;
  let phase: LayoutPhase = "settled";
  let timer: ReturnType<typeof setTimeout> | null = null;
  const setPending = (next: boolean) => {
    if (pendingFollow === next) return;
    pendingFollow = next;
    onPendingChange?.(next);
  };
  const cancel = () => {
    if (timer !== null) clearTimeout(timer);
    timer = null;
  };
  const schedule = (delayMs: number) => {
    cancel();
    timer = setTimeout(() => {
      timer = null;
      if (
        !follows ||
        !surfaceId ||
        !latest ||
        phase !== "settled" ||
        sameBrowserViewportSize(latest, lastSent) ||
        held()
      )
        return;
      if (send(surfaceId, latest) !== false) {
        lastSent = latest;
        pendingExactCommit = false;
      }
      setPending(false);
    }, delayMs);
  };
  return {
    dispose: () => {
      cancel();
      setPending(false);
    },
    observe: (
      nextSurfaceId: BrowserTabSummary["id"] | null,
      size: BrowserViewportSize | null,
      nextFollows: boolean,
      nextPhase: LayoutPhase,
      nextSizeOwner: BrowserSizeOwner,
    ) => {
      if (surfaceId !== nextSurfaceId || (nextFollows && !follows)) {
        cancel();
        lastSent = null;
        pendingExactCommit = false;
      }
      if (
        (sizeOwner === "self" && nextSizeOwner !== "self") ||
        (sizeOwner === "other" && nextSizeOwner === "none")
      ) {
        cancel();
        lastSent = null;
        pendingExactCommit = false;
      }
      const settledNow = phase !== "settled" && nextPhase === "settled";
      if (settledNow) pendingExactCommit = true;
      const sizeChanged = !sameBrowserViewportSize(size, latest);
      surfaceId = nextSurfaceId;
      follows = nextFollows;
      latest = size;
      phase = nextPhase;
      sizeOwner = nextSizeOwner;
      if (!follows || !surfaceId || !latest) {
        cancel();
        setPending(false);
        return;
      }
      if (sameBrowserViewportSize(latest, lastSent)) {
        pendingExactCommit = false;
        cancel();
        setPending(false);
        return;
      }
      setPending(true);
      if (phase !== "settled") {
        cancel();
        return;
      }
      if (lastSent === null || pendingExactCommit) {
        if (settledNow || timer === null || sizeChanged) schedule(0);
        return;
      }
      const microJitter =
        Math.abs(latest.width - lastSent.width) <= viewportMicroJitterPx &&
        Math.abs(latest.height - lastSent.height) <= viewportMicroJitterPx;
      // Coalesce continuous OS window resize ticks behind a trailing quiet window; 1-2 px
      // micro-jitter waits longer so transient bounces are suppressed without losing exact sizes.
      if (sizeChanged || timer === null) {
        schedule(microJitter ? viewportMicroJitterSettleMs : viewportResizeSettleMs);
      }
    },
  };
}

function sameBrowserViewportSize(
  left: BrowserViewportSize | null,
  right: BrowserViewportSize | null,
): boolean {
  return left?.width === right?.width && left?.height === right?.height;
}

function browserViewportFocused(): boolean {
  return document.visibilityState === "visible" && document.hasFocus();
}

interface BrowserFramePoint {
  readonly geometryRevision: number;
  readonly captureRevision?: number;
  readonly surfaceId: BrowserFrameView["header"]["surfaceId"];
  readonly viewportHeight: number;
  readonly viewportWidth: number;
  readonly x: number;
  readonly y: number;
}

export function normalizedBrowserFramePoint(
  container: BrowserFrameRect,
  frame: BrowserFrameView | null,
  clientX: number,
  clientY: number,
  clampOutside: boolean,
): BrowserFramePoint | null {
  if (!frame) return null;
  const content = browserPictureContentRect(container, frame.header);
  if (!content) return null;
  const rawX = (clientX - content.left) / content.width;
  const rawY = (clientY - content.top) / content.height;
  if (!clampOutside && (rawX < 0 || rawX > 1 || rawY < 0 || rawY > 1)) return null;
  return {
    geometryRevision: frame.header.geometryRevision,
    ...(frame.header.capture ? { captureRevision: frame.header.capture.revision } : {}),
    surfaceId: frame.header.surfaceId,
    viewportHeight: frame.header.viewportHeight,
    viewportWidth: frame.header.viewportWidth,
    x: clamp(rawX),
    y: clamp(rawY),
  };
}

/** Long past a sent viewport.follow's round trip, so Fit never flickers while the match lands. */
const followSettleMs = 500;

/** A trailing sample uses this frame's send. Allow a new leading sample after an idle frame. */
function scheduleMotionFrame(frame: { current: number | null }, flush: () => boolean): void {
  frame.current = requestAnimationFrame(function next() {
    frame.current = null;
    if (flush()) frame.current = requestAnimationFrame(next);
  });
}

export interface QueuedWheelCommand {
  readonly deltaMode: number;
  readonly modifiersKey: string;
  readonly command: Extract<BrowserCommand, { type: "input.wheel" }>;
}

/**
 * Whether two queued frontend wheel commands may coalesce within one animation frame.
 * Ctrl-wheel (pinch zoom) and perpendicular single-axis gestures are never merged.
 */
export function canMergeQueuedWheel(queued: QueuedWheelCommand, next: QueuedWheelCommand): boolean {
  if (
    queued.command.modifiers?.includes("control") ||
    next.command.modifiers?.includes("control")
  ) {
    return false;
  }
  return (
    queued.deltaMode === next.deltaMode &&
    queued.modifiersKey === next.modifiersKey &&
    queued.command.surfaceId === next.command.surfaceId &&
    queued.command.geometryRevision === next.command.geometryRevision &&
    queued.command.captureRevision === next.command.captureRevision &&
    queued.command.x === next.command.x &&
    queued.command.y === next.command.y &&
    canMergeWheelDirection(
      queued.command.deltaX,
      queued.command.deltaY,
      next.command.deltaX,
      next.command.deltaY,
    )
  );
}

/** True when two wheel deltas share an active scroll axis without reversing primary direction. */
function canMergeWheelDirection(bx: number, by: number, nx: number, ny: number): boolean {
  const sharedActiveAxis = (bx !== 0 && nx !== 0) || (by !== 0 && ny !== 0);
  if (!sharedActiveAxis) return bx === 0 && by === 0 && nx === 0 && ny === 0;
  const xSame = bx === 0 || nx === 0 || Math.sign(bx) === Math.sign(nx);
  const ySame = by === 0 || ny === 0 || Math.sign(by) === Math.sign(ny);
  if (xSame && ySame) return true;
  if (ySame && Math.abs(by) >= 4 && Math.abs(ny) >= 4 && Math.abs(bx) <= 3 && Math.abs(nx) <= 3) {
    return true;
  }
  if (xSame && Math.abs(bx) >= 4 && Math.abs(nx) >= 4 && Math.abs(by) <= 3 && Math.abs(ny) <= 3) {
    return true;
  }
  return false;
}

/** Keep each wire delta representable without losing a large native scroll. */
function sendWheel(
  send: (command: BrowserCommand) => void,
  command: Extract<BrowserCommand, { type: "input.wheel" }>,
): void {
  const pieces = Math.max(
    1,
    Math.ceil(Math.max(Math.abs(command.deltaX), Math.abs(command.deltaY)) / 100_000),
  );
  // Native wheel deltas are finite. Preserve boundary validation for malformed input.
  if (!Number.isFinite(pieces)) {
    send(command);
    return;
  }
  let x = command.deltaX,
    y = command.deltaY;
  for (let i = pieces; i > 0; i--) {
    const deltaX = x / i,
      deltaY = y / i;
    send({ ...command, deltaX, deltaY });
    x -= deltaX;
    y -= deltaY;
  }
}

function clamp(value: number): number {
  return Math.min(1, Math.max(0, value));
}

function keyboardModifiers(event: {
  altKey: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
  shiftKey: boolean;
}) {
  const modifiers: Array<"alt" | "control" | "meta" | "shift"> = [];
  if (event.altKey) modifiers.push("alt");
  if (event.ctrlKey) modifiers.push("control");
  if (event.metaKey) modifiers.push("meta");
  if (event.shiftKey) modifiers.push("shift");
  return modifiers;
}

/** The native body takes no input: its transparent hole reveals the real page view. */
export function NativeBrowserViewport({
  bounds,
  stage,
  sized,
  previewing,
}: {
  readonly bounds: DesktopWindowRect | null;
  readonly stage: DesktopWindowRect | null;
  readonly sized: boolean;
  readonly previewing: boolean;
}) {
  return (
    <div className={`browser-native-well${bounds ? " is-placed" : ""}`}>
      {bounds && stage ? (
        <div
          className={`browser-page-hole${sized ? " is-sized" : ""}`}
          style={
            sized
              ? {
                  left: bounds.x - stage.x,
                  top: bounds.y - stage.y,
                  width: bounds.width,
                  height: bounds.height,
                }
              : { inset: 0 }
          }
        />
      ) : null}
      {sized ? (
        <div aria-hidden className={`browser-well__brackets${previewing ? " is-previewing" : ""}`}>
          <i />
          <i />
          <i />
          <i />
        </div>
      ) : null}
    </div>
  );
}

function noEditingSubscription(): () => void {
  return () => undefined;
}
function noEditingState(): null {
  return null;
}
export function sameBrowserFrameGeometry(
  left: BrowserFrameView | null,
  right: BrowserFrameView | null,
): boolean {
  const a = left?.header,
    b = right?.header;
  return (
    !!a &&
    !!b &&
    a.surfaceId === b.surfaceId &&
    a.geometryRevision === b.geometryRevision &&
    a.capture?.revision === b.capture?.revision &&
    a.capture?.width === b.capture?.width &&
    a.capture?.height === b.capture?.height &&
    a.viewportWidth === b.viewportWidth &&
    a.viewportHeight === b.viewportHeight &&
    a.rasterWidth === b.rasterWidth &&
    a.rasterHeight === b.rasterHeight
  );
}
/** Context is normalized in the full page; a presented capture may show only its top-left region. */
export function mappedBrowserCaret(
  container: BrowserFrameRect,
  frame: BrowserFrameView | null,
  caret: EditingCaret,
): { left: number; top: number; height: number } | null {
  const box = mappedBrowserBox(container, frame, { ...caret, width: 0 });
  return box && { left: box.left, top: box.top, height: box.height };
}
/** A field's box, normalized like a caret; null while its corner is outside the picture. */
export function mappedBrowserBox(
  container: BrowserFrameRect,
  frame: BrowserFrameView | null,
  box: PersonFillAnchor,
): AutofillFieldBox | null {
  if (!frame) return null;
  const content = browserPictureContentRect(container, frame.header);
  if (!content) return null;
  const width = frame.header.capture?.width ?? frame.header.viewportWidth;
  const height = frame.header.capture?.height ?? frame.header.viewportHeight;
  const scaleX = (frame.header.viewportWidth / width) * content.width,
    scaleY = (frame.header.viewportHeight / height) * content.height;
  const x = box.x * scaleX,
    y = box.y * scaleY;
  if (x < 0 || x > content.width || y < 0 || y > content.height) return null;
  return {
    left: content.left + x,
    top: content.top + y,
    width: box.width * scaleX,
    height: box.height * scaleY,
  };
}
