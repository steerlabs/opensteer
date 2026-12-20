import type { BrowserNavigationError, BrowserTabHistory } from "@opensteer/core";
import { BrowserSessionIdSchema, type BrowserSurfaceId } from "@opensteer/core";
import type { HostClient } from "@opensteer/client/host";
import type {
  DesktopBrowserLocalCommand,
  DesktopBrowserPresentationEvent,
  DesktopBrowserPresentationTarget,
  DesktopWindowRect,
} from "@opensteer/protocol/desktop";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type RefObject,
} from "react";
import { desktopBridge } from "../../desktop/desktop-bridge.js";
import {
  nativeBrowserPresented,
  nativeBrowserPresentationPending,
} from "../native-browser-overlays.js";

export type BrowserHandoff = "pending" | "admitted" | "terminal";

export type NativeBrowserPlacement = Extract<DesktopBrowserPresentationEvent, { type: "placed" }>;
export type NativeBrowserNavigation = Extract<
  DesktopBrowserPresentationEvent,
  { type: "navigation" }
>;
export interface NativePlacementStore {
  readonly get: () => NativeBrowserPlacement | null;
  readonly subscribe: (listener: () => void) => () => void;
}
export interface NativeProgressStore {
  readonly get: () => number | null;
  readonly subscribe: (listener: () => void) => () => void;
}
type FindResult = Extract<DesktopBrowserPresentationEvent, { type: "find" }>;

const placementSettleMs = 150;

function sameNavigationError(
  left: BrowserNavigationError | null,
  right: BrowserNavigationError | null,
): boolean {
  if (left === right) return true;
  if (!left || !right) return false;
  return (
    left.kind === right.kind &&
    left.code === right.code &&
    left.failedUrl === right.failedUrl &&
    left.detail === right.detail
  );
}

function sameTabHistory(
  left: BrowserTabHistory | null | undefined,
  right: BrowserTabHistory | null | undefined,
): boolean {
  if (left === right) return true;
  if (!left || !right) return false;
  if (left.index !== right.index || left.entries.length !== right.entries.length) return false;
  for (let i = 0; i < left.entries.length; i++) {
    const a = left.entries[i]!;
    const b = right.entries[i]!;
    if (a.index !== b.index || a.url !== b.url || a.title !== b.title) return false;
  }
  return true;
}

/**
 * Whether two `navigation` events carry the same React-chrome-visible fields outside
 * continuous `progress` ticks. Pure `progress` updates flow through `progressStore`
 * directly into the progress bar leaf without re-rendering the view or toolbar.
 */
function sameNavigationChrome(
  left: NativeBrowserNavigation | null,
  right: NativeBrowserNavigation | null,
): boolean {
  if (left === right) return true;
  if (!left || !right) return false;
  return (
    left.presentationId === right.presentationId &&
    left.revision === right.revision &&
    left.sessionId === right.sessionId &&
    left.surfaceId === right.surfaceId &&
    left.url === right.url &&
    left.pendingUrl === right.pendingUrl &&
    left.loading === right.loading &&
    left.canGoBack === right.canGoBack &&
    left.canGoForward === right.canGoForward &&
    left.zoomFactor === right.zoomFactor &&
    sameNavigationError(left.navigationError, right.navigationError) &&
    sameTabHistory(left.history, right.history)
  );
}

function sameRect(left: DesktopWindowRect | null, right: DesktopWindowRect): boolean {
  return (
    left !== null &&
    left.x === right.x &&
    left.y === right.y &&
    left.width === right.width &&
    left.height === right.height
  );
}

/**
 * Whether two `placed` events carry the same React-visible presentation flags: continuous
 * `{ x, y, width, height }` drag ticks on a stage-filling native page need no React re-render.
 */
function samePlacementState(
  left: NativeBrowserPlacement | null,
  right: NativeBrowserPlacement | null,
): boolean {
  if (left === right) return true;
  if (!left || !right) return false;
  if (
    left.presentationId !== right.presentationId ||
    left.revision !== right.revision ||
    left.sessionId !== right.sessionId ||
    left.surfaceId !== right.surfaceId ||
    left.appZoomFactor !== right.appZoomFactor ||
    left.zoomFactor !== right.zoomFactor ||
    left.glass !== right.glass ||
    (left.parked === true) !== (right.parked === true) ||
    left.croppedBottom !== right.croppedBottom ||
    left.croppedRight !== right.croppedRight
  )
    return false;
  const leftGeo = nativeBrowserGeometry(left)!;
  const rightGeo = nativeBrowserGeometry(right)!;
  if (leftGeo.sized !== rightGeo.sized || leftGeo.fitAvailable !== rightGeo.fitAvailable)
    return false;
  if (
    rightGeo.sized &&
    (left.bounds.x - left.stage.x !== right.bounds.x - right.stage.x ||
      left.bounds.y - left.stage.y !== right.bounds.y - right.stage.y ||
      left.bounds.width !== right.bounds.width ||
      left.bounds.height !== right.bounds.height)
  )
    return false;
  if (
    rightGeo.fitAvailable &&
    (left.viewport.width !== right.viewport.width || left.viewport.height !== right.viewport.height)
  )
    return false;
  return true;
}

export function useBrowserPresentationMode(
  hostClient: HostClient,
  sessionId: string,
  sessionReady: boolean,
) {
  const bridge = desktopBridge()?.browserPresentation;
  const [result, setResult] = useState<{
    hostClient: HostClient;
    sessionId: string;
    mode: "native" | "streamed" | "pending";
    error: string | null;
  }>({ hostClient, sessionId, mode: bridge ? "pending" : "streamed", error: null });
  useEffect(() => {
    if (
      !bridge ||
      !sessionReady ||
      (result.hostClient === hostClient &&
        result.sessionId === sessionId &&
        (result.mode !== "pending" || result.error !== null))
    )
      return;
    let current = true;
    void bridge
      .isLocal({ sessionId: BrowserSessionIdSchema.parse(sessionId) })
      .then((local) => {
        if (current)
          setResult({
            hostClient,
            sessionId,
            mode: local ? "native" : "streamed",
            error: null,
          });
      })
      .catch(() => {
        if (current)
          setResult({ hostClient, sessionId, mode: "pending", error: "This tab can’t be shown." });
      });
    return () => {
      current = false;
    };
  }, [bridge, hostClient, sessionId, sessionReady, result]);
  return result.hostClient === hostClient && result.sessionId === sessionId
    ? result
    : {
        sessionId,
        mode: bridge ? ("pending" as const) : ("streamed" as const),
        error: null,
      };
}

/** Keeps the presentation identity across tab changes; only main places the actual page. */
export function useNativeBrowserPresentation({
  active,
  handoff,
  sessionId,
  surfaceId,
  stageRef,
  onUnavailable,
}: {
  readonly active: boolean;
  readonly handoff: BrowserHandoff;
  readonly sessionId: string;
  readonly surfaceId: BrowserSurfaceId;
  readonly stageRef: RefObject<HTMLDivElement | null>;
  readonly onUnavailable?: (surfaceId: BrowserSurfaceId) => boolean;
}) {
  const bridge = desktopBridge()?.browserPresentation;
  const target = useRef<DesktopBrowserPresentationTarget | null>(null);
  const [navigation, setNavigation] = useState<NativeBrowserNavigation | null>(null);
  const [placement, setPlacement] = useState<NativeBrowserPlacement | null>(null);
  const latestPlacement = useRef<NativeBrowserPlacement | null>(null);
  const placementListeners = useRef(new Set<() => void>());
  const placementStore = useMemo<NativePlacementStore>(
    () => ({
      get: () => latestPlacement.current,
      subscribe: (listener) => {
        placementListeners.current.add(listener);
        return () => {
          placementListeners.current.delete(listener);
        };
      },
    }),
    [],
  );
  const latestProgress = useRef<number | null>(null);
  const progressListeners = useRef(new Set<() => void>());
  const progressStore = useMemo<NativeProgressStore>(
    () => ({
      get: () => latestProgress.current,
      subscribe: (listener) => {
        progressListeners.current.add(listener);
        return () => {
          progressListeners.current.delete(listener);
        };
      },
    }),
    [],
  );
  const [error, setError] = useState<string | null>(null);
  const [fullscreen, setFullscreen] = useState(false);
  const [findResult, setFindResult] = useState<FindResult | null>(null);
  const onUnavailableRef = useRef(onUnavailable);
  onUnavailableRef.current = onUnavailable;
  const desired = useRef({ active, handoff, sessionId, surfaceId, generation: 0 });
  const previous = desired.current;
  desired.current = {
    active,
    handoff,
    sessionId,
    surfaceId,
    generation:
      previous.generation +
      Number(
        previous.active !== active ||
          previous.handoff !== handoff ||
          previous.sessionId !== sessionId ||
          previous.surfaceId !== surfaceId,
      ),
  };
  const schedule = useRef<(immediate?: boolean) => void>(() => {});

  useLayoutEffect(() => {
    if (!bridge || !active) return;
    setError(null);
    let disposed = false;
    let frame = 0;
    let queued = false;
    let busy = false;
    let pending: (() => void) | null = null;
    const finishPending = () => {
      pending?.();
      pending = null;
    };
    let dirty = false;
    let showingSession: string | null = null;
    let showingSurface: BrowserSurfaceId | null = null;
    let lastRect: DesktopWindowRect | null = null;
    let showingGeneration: number | null = null;
    let blockedGeneration: number | null = null;
    let pendingEvents: DesktopBrowserPresentationEvent[] = [];
    let committedPlacement: NativeBrowserPlacement | null = null;
    let committedNavigation: NativeBrowserNavigation | null = null;
    let settleTimer: ReturnType<typeof setTimeout> | null = null;
    const clearSettleTimer = () => {
      if (settleTimer !== null) {
        clearTimeout(settleTimer);
        settleTimer = null;
      }
    };
    const publishProgress = (next: number | null) => {
      if (latestProgress.current === next) return;
      latestProgress.current = next;
      for (const listener of progressListeners.current) listener();
    };
    const commitNavigation = (next: NativeBrowserNavigation | null) => {
      committedNavigation = next;
      publishProgress(next?.progress ?? null);
      setNavigation(next);
    };
    const publishPlacement = (next: NativeBrowserPlacement | null) => {
      if (latestPlacement.current === next) return;
      latestPlacement.current = next;
      for (const listener of placementListeners.current) listener();
    };
    const commitPlacement = (next: NativeBrowserPlacement | null) => {
      clearSettleTimer();
      committedPlacement = next;
      publishPlacement(next);
      setPlacement(next);
    };
    const event = (event: DesktopBrowserPresentationEvent, buffer = true) => {
      if (
        event.type === "key" ||
        event.type === "window-focus" ||
        event.type === "local-tab" ||
        event.type === "local-tab-ended" ||
        event.type === "local-profiles"
      )
        return;
      if (busy && buffer && event.type !== "ended") {
        pendingEvents.push(event);
        return;
      }
      const current = target.current;
      if (!current) {
        if (busy && buffer) pendingEvents.push(event);
        return;
      }
      if (event.presentationId !== current.presentationId) {
        if (busy && buffer) pendingEvents.push(event);
        return;
      }
      if (event.type !== "ended" && showingGeneration !== desired.current.generation) return;
      if ("revision" in event && event.revision < current.revision) return;
      if ("revision" in event) target.current = { ...current, revision: event.revision };
      if (event.type === "navigation") {
        if (event.sessionId === showingSession && event.surfaceId === showingSurface) {
          const merged =
            event.history === undefined &&
            committedNavigation &&
            committedNavigation.sessionId === event.sessionId &&
            committedNavigation.surfaceId === event.surfaceId &&
            committedNavigation.history !== undefined
              ? { ...event, history: committedNavigation.history }
              : event;
          if (!sameNavigationChrome(committedNavigation, merged)) {
            commitNavigation(merged);
          } else {
            publishProgress(merged.progress);
          }
          if (merged.navigationError) finishPending();
        }
      } else if (event.type === "placed") {
        if (!samePlacementState(committedPlacement, event)) {
          commitPlacement(event);
        } else {
          publishPlacement(event);
          if (
            committedPlacement !== null &&
            (committedPlacement.geometryRevision !== event.geometryRevision ||
              committedPlacement.viewport.width !== event.viewport.width ||
              committedPlacement.viewport.height !== event.viewport.height ||
              !sameRect(committedPlacement.bounds, event.bounds) ||
              !sameRect(committedPlacement.stage, event.stage))
          ) {
            clearSettleTimer();
            settleTimer = setTimeout(() => {
              settleTimer = null;
              if (!disposed && latestPlacement.current) commitPlacement(latestPlacement.current);
            }, placementSettleMs);
          } else {
            clearSettleTimer();
          }
        }
        nativeBrowserPresented(
          event.parked ? null : { presentationId: event.presentationId, revision: event.revision },
        );
        finishPending();
      } else if (event.type === "find") setFindResult(event);
      else if (event.type === "fullscreen") setFullscreen(event.active);
      else if (event.type === "ended") {
        finishPending();
        // Only an explicit new selection can revive an ended presentation.
        commitNavigation(null);
        blockedGeneration = showingGeneration;
        target.current = null;
        commitPlacement(null);
        nativeBrowserPresented(null);
        if (showingGeneration === desired.current.generation) {
          setError(
            event.reason === "access-ended"
              ? "Access to this tab ended."
              : event.reason === "released"
                ? null
                : "This tab can’t be shown.",
          );
        }
        schedule.current();
      }
    };
    const unsubscribe = bridge.onEvent(event);
    const release = () => {
      finishPending();
      const current = target.current;
      target.current = null;
      commitPlacement(null);
      commitNavigation(null);
      setFullscreen(false);
      setFindResult(null);
      nativeBrowserPresented(null);
      if (current) void bridge.release(current).catch(() => undefined);
      showingSession = null;
      showingSurface = null;
      showingGeneration = null;
      lastRect = null;
    };
    const measure = async () => {
      frame = 0;
      queued = false;
      if (disposed) return;
      if (busy) {
        dirty = true;
        return;
      }
      const next = desired.current;
      if (!next.active || next.handoff !== "admitted") {
        blockedGeneration = null;
        setError(null);
        // A same-session tab switch keeps the outgoing page visually on-stage while
        // the Host admits the incoming surface (main blocks input during retarget).
        // Cross-session switches release immediately so the old session takes no input.
        if (
          next.active &&
          next.handoff === "pending" &&
          target.current &&
          showingSession === next.sessionId &&
          showingSurface !== next.surfaceId
        )
          return;
        release();
        return;
      }
      if (blockedGeneration === next.generation) return;
      const element = stageRef.current;
      if (!element) return;
      const box = element.getBoundingClientRect();
      const rect: DesktopWindowRect = { x: box.x, y: box.y, width: box.width, height: box.height };
      if (!rect.width || !rect.height) {
        if (
          document.visibilityState === "hidden" &&
          showingSession === next.sessionId &&
          showingSurface === next.surfaceId
        )
          return;
        release();
        return;
      }
      if (
        target.current &&
        showingSession === next.sessionId &&
        showingSurface === next.surfaceId &&
        sameRect(lastRect, rect) &&
        showingGeneration === next.generation
      )
        return;
      busy = true;
      finishPending();
      pending = nativeBrowserPresentationPending();
      try {
        if (!target.current || showingSession !== next.sessionId) {
          // New session admission precedes release of the previous session's presentation.
          const result = await bridge.present({
            sessionId: BrowserSessionIdSchema.parse(next.sessionId),
            surfaceId: next.surfaceId,
            rect,
          });
          if (disposed || desired.current.generation !== next.generation) {
            await bridge.release(result);
            return;
          }
          target.current = result;
        } else {
          const current = target.current;
          const result = await bridge.update({
            presentationId: current.presentationId,
            rect,
            surfaceId: next.surfaceId,
          });
          if (disposed || desired.current.generation !== next.generation) {
            release();
            return;
          }
          if (target.current?.presentationId === current.presentationId)
            target.current = {
              ...current,
              revision: Math.max(target.current.revision, result.revision),
            };
        }
        showingSession = next.sessionId;
        showingSurface = next.surfaceId;
        showingGeneration = next.generation;
        lastRect = rect;
        setError(null);
        const buffered = pendingEvents;
        pendingEvents = [];
        for (const item of buffered) event(item, false);
      } catch (caught) {
        if (!disposed && desired.current.generation === next.generation) {
          release();
          if (isPageUnavailableError(caught) && onUnavailableRef.current?.(next.surfaceId)) return;
          blockedGeneration = next.generation;
          setError("This tab can’t be shown.");
        }
      } finally {
        // A successful request stays pending until placed arrives, even if IPC resolves first.
        if (disposed || !target.current) finishPending();
        busy = false;
        if (dirty || desired.current.generation !== next.generation) {
          dirty = false;
          queue(desired.current.generation !== next.generation);
        }
      }
    };
    const queue = (immediate = false) => {
      if (disposed) return;
      if (immediate && frame) {
        cancelAnimationFrame(frame);
        frame = 0;
        queued = false;
      }
      if (queued) return;
      queued = true;
      // Discrete surface/handoff switches and hidden windows run on a microtask
      // instead of waiting a full animation frame; continuous layout changes coalesce on rAF.
      if (immediate || document.visibilityState === "hidden") queueMicrotask(() => void measure());
      else frame = requestAnimationFrame(() => void measure());
    };
    const queueLayout = () => queue(false);
    const visibility = () => {
      if (document.visibilityState !== "hidden") {
        queue(true);
        return;
      }
      if (!frame) return;
      cancelAnimationFrame(frame);
      frame = 0;
      queued = false;
      queue(true);
    };
    schedule.current = queue;
    const element = stageRef.current;
    // Direct ResizeObserver avoids double-rAF (queueLayout already coalesces onto one rAF).
    const resizeObserver =
      element && typeof ResizeObserver !== "undefined" ? new ResizeObserver(queueLayout) : null;
    if (resizeObserver && element) {
      resizeObserver.observe(element);
      if (element.parentElement) resizeObserver.observe(element.parentElement);
    }
    // Only watch `hidden` on layout containers (never `class`/`style` up to `<html>`, which
    // fires on `.is-resizing-pane` and unrelated root class toggles).
    const hiddenObserver = new MutationObserver(queueLayout);
    const scrollAncestors: EventTarget[] = [document];
    let ancestor: HTMLElement | null = element?.parentElement ?? null;
    if (element) hiddenObserver.observe(element, { attributes: true, attributeFilter: ["hidden"] });
    while (ancestor && ancestor !== document.body && ancestor !== document.documentElement) {
      scrollAncestors.push(ancestor);
      hiddenObserver.observe(ancestor, { attributes: true, attributeFilter: ["hidden"] });
      ancestor = ancestor.parentElement;
    }
    window.addEventListener("resize", queueLayout);
    for (const targetAncestor of scrollAncestors) {
      targetAncestor.addEventListener("scroll", queueLayout, { passive: true });
    }
    document.addEventListener("visibilitychange", visibility);
    queue(true);
    return () => {
      disposed = true;
      clearSettleTimer();
      cancelAnimationFrame(frame);
      resizeObserver?.disconnect();
      hiddenObserver.disconnect();
      unsubscribe();
      window.removeEventListener("resize", queueLayout);
      for (const targetAncestor of scrollAncestors) {
        targetAncestor.removeEventListener("scroll", queueLayout);
      }
      document.removeEventListener("visibilitychange", visibility);
      release();
      schedule.current = () => {};
    };
  }, [active, bridge, stageRef]);
  useLayoutEffect(() => {
    schedule.current(true);
  }, [handoff, sessionId, surfaceId]);
  const focusPage = useCallback(() => {
    if (bridge && target.current) void bridge.focusPage(target.current).catch(() => undefined);
  }, [bridge]);
  const command = useCallback(
    async (command: DesktopBrowserLocalCommand) => {
      const current = target.current;
      if (
        !bridge ||
        !current ||
        desired.current.surfaceId !== surfaceId ||
        desired.current.sessionId !== sessionId
      )
        throw new Error("The local page is no longer selected.");
      return bridge.update({
        presentationId: current.presentationId,
        local: { revision: current.revision, surfaceId, command },
      });
    },
    [bridge, sessionId, surfaceId],
  );
  return {
    navigation:
      active && navigation?.sessionId === sessionId && navigation.surfaceId === surfaceId
        ? navigation
        : null,
    command,
    bridge,
    error: active ? error : null,
    findResult,
    focusPage,
    fullscreen,
    placement,
    placementStore,
    progressStore,
    target,
  };
}
/** All renderer crop and size affordances derive from this placement once. */
export function nativeBrowserGeometry(placement: NativeBrowserPlacement | null) {
  if (!placement) return null;
  const { bounds, stage, viewport, appZoomFactor } = placement;
  const parked = placement.parked === true;
  return {
    croppedBottom: placement.croppedBottom,
    croppedRight: placement.croppedRight,
    parked,
    sized: bounds.width !== stage.width || bounds.height !== stage.height,
    fitAvailable:
      parked ||
      Math.abs(viewport.width / appZoomFactor - stage.width) > 1 ||
      Math.abs(viewport.height / appZoomFactor - stage.height) > 1,
  };
}
export type NativeBrowserGeometry = NonNullable<ReturnType<typeof nativeBrowserGeometry>>;

function isPageUnavailableError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "reason" in error &&
    (error as { readonly reason?: unknown }).reason === "page-unavailable"
  );
}
