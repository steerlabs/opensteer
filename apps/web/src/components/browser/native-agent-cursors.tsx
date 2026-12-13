import { threadMark, threadInDirectory } from "@opensteer/client/host";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import {
  placeActivityPoint,
  type HostClient,
  type PlaceActivity,
  type PlaceActivityGeometry,
} from "@opensteer/client/host";
import {
  type DesktopBrowserPresentationEvent,
  type DesktopGlassScene,
} from "@opensteer/protocol/desktop";
import type { NativeBrowserGeometry, NativePlacementStore } from "./native-browser-presentation.js";
import { useMediaQuery } from "../../ui-utils.js";
import { useNativeBrowserLayer } from "../native-browser-overlays.js";
import { useTaskDirectory } from "../workspace/task-directory.js";
import { GlassScene } from "../workspace/glass-scene.js";
import { ownCursor } from "../workspace/task-mark.js";
import { cursorFadeMs, neutralCursorPoint } from "../workspace/cursor-motion.js";
import { desktopBridge } from "../../desktop/desktop-bridge.js";

type Placement = Extract<DesktopBrowserPresentationEvent, { type: "placed" }>;

interface ShownCursor {
  readonly record: PlaceActivity;
  readonly point: { readonly x: number; readonly y: number } | null;
  readonly leaving: boolean;
}

export function NativeAgentCursors({
  hostClient,
  placeKey,
  placement,
  placementStore,
  geometry,
}: {
  readonly hostClient: HostClient;
  readonly placeKey: string;
  readonly placement: Placement;
  readonly placementStore?: NativePlacementStore;
  readonly geometry: NativeBrowserGeometry;
}) {
  const { raised } = useNativeBrowserLayer();
  const directory = useTaskDirectory(hostClient);
  const reducedMotion = useMediaQuery("(prefers-reduced-motion: reduce)");
  const [records, setRecords] = useState<readonly ShownCursor[]>([]);
  const liveNeeded = records.length > 0 || geometry.croppedBottom || geometry.croppedRight;
  const livePlacement = useSyncExternalStore(
    liveNeeded && placementStore ? placementStore.subscribe : noSubscription,
    () => (liveNeeded && placementStore ? placementStore.get() : placement),
    () => placement,
  );
  const activePlacement =
    livePlacement &&
    livePlacement.presentationId === placement.presentationId &&
    livePlacement.sessionId === placement.sessionId &&
    livePlacement.surfaceId === placement.surfaceId
      ? livePlacement
      : placement;
  const glassSupported = activePlacement.glass;
  useEffect(() => {
    const bridge = desktopBridge()?.browserPresentation;
    if (!bridge || !glassSupported) return;
    const target = {
      presentationId: activePlacement.presentationId,
      revision: activePlacement.revision,
    };
    return () => bridge.setGlass({ ...target, scene: null });
  }, [glassSupported, activePlacement.presentationId, activePlacement.revision]);
  const view = useMemo<PlaceActivityGeometry>(
    () => ({
      geometryRevision: activePlacement.geometryRevision,
      surfaceId: activePlacement.surfaceId,
      viewportHeight: activePlacement.viewport.height,
      viewportWidth: activePlacement.viewport.width,
    }),
    [
      activePlacement.geometryRevision,
      activePlacement.surfaceId,
      activePlacement.viewport.height,
      activePlacement.viewport.width,
    ],
  );
  const placementSource = useRef({ placement, placementStore });
  placementSource.current = { placement, placementStore };
  const refresh = useRef<() => void>(() => undefined);
  useLayoutEffect(() => {
    refresh.current();
  }, [view]);
  useEffect(() => {
    // Each thread's record and where its cursor was last known to be, as
    // fractions of the page's view: a record without a point keeps it there.
    const shown = new Map<string, Omit<ShownCursor, "leaving">>();
    // A removed cursor is still sent, as leaving, while the glass fades it out.
    const fading = new Map<string, ReturnType<typeof setTimeout>>();
    const publish = () =>
      setRecords((previous) =>
        shown.size === 0
          ? previous.length === 0
            ? previous
            : []
          : [...shown].map(([threadId, value]) => ({ ...value, leaving: fading.has(threadId) })),
      );
    const update = () => {
      const current = new Map<string, PlaceActivity>(
        hostClient.placeActivity(placeKey).map((record) => [record.threadId, record]),
      );
      for (const threadId of shown.keys())
        if (!current.has(threadId) && !fading.has(threadId))
          fading.set(
            threadId,
            setTimeout(() => {
              fading.delete(threadId);
              shown.delete(threadId);
              publish();
            }, cursorFadeMs),
          );
      const { placement: base, placementStore: store } = placementSource.current;
      const latest = store?.get() ?? null;
      const liveNow =
        latest &&
        latest.presentationId === base.presentationId &&
        latest.sessionId === base.sessionId &&
        latest.surfaceId === base.surfaceId
          ? latest
          : base;
      const liveView: PlaceActivityGeometry = {
        geometryRevision: liveNow.geometryRevision,
        surfaceId: liveNow.surfaceId,
        viewportHeight: liveNow.viewport.height,
        viewportWidth: liveNow.viewport.width,
      };
      for (const [threadId, record] of current) {
        clearTimeout(fading.get(threadId));
        fading.delete(threadId);
        // A native page has no captured region: a record places its cursor or says nothing.
        const at = placeActivityPoint(record, liveView);
        shown.set(threadId, {
          record,
          point: at.kind === "point" ? at : (shown.get(threadId)?.point ?? null),
        });
      }
      publish();
    };
    refresh.current = update;
    const unsubscribe = hostClient.subscribePlaceActivity(placeKey, update);
    update();
    return () => {
      refresh.current = () => undefined;
      unsubscribe();
      for (const timer of fading.values()) clearTimeout(timer);
    };
  }, [hostClient, placeKey]);
  const scene = useMemo<DesktopGlassScene>(
    () => ({
      croppedBottom: activePlacement.croppedBottom,
      croppedRight: activePlacement.croppedRight,
      geometryRevision: activePlacement.geometryRevision,
      reducedMotion,
      cursors: records.slice(0, 32).map(({ record, point, leaving }) => {
        const at = point ?? neutralCursorPoint;
        const mark = threadMark(record.threadId, directory.snapshot);
        const own = ownCursor(record.threadId, directory.snapshot);
        return {
          icon: own ? null : mark.icon,
          color: own ? null : mark.color,
          home: own,
          leaving,
          threadId: record.threadId,
          title: threadInDirectory(record.threadId, directory.snapshot)?.title ?? "Task",
          x: at.x * activePlacement.viewport.width,
          y: at.y * activePlacement.viewport.height,
        };
      }),
    }),
    [
      activePlacement.croppedBottom,
      activePlacement.croppedRight,
      activePlacement.geometryRevision,
      reducedMotion,
      records,
      activePlacement.viewport.width,
      activePlacement.viewport.height,
      directory.snapshot,
    ],
  );
  const visibleScene =
    scene.cursors.length || scene.croppedBottom || scene.croppedRight ? scene : null;
  useEffect(() => {
    const bridge = desktopBridge()?.browserPresentation;
    if (!bridge || !glassSupported) return;
    const target = {
      presentationId: activePlacement.presentationId,
      revision: activePlacement.revision,
    };
    bridge.setGlass({
      ...target,
      scene: raised ? null : visibleScene,
    });
  }, [
    glassSupported,
    activePlacement.presentationId,
    activePlacement.revision,
    raised,
    visibleScene,
  ]);
  return raised && scene ? (
    <div
      className="native-app-cursors"
      style={{
        left: activePlacement.bounds.x - activePlacement.stage.x,
        top: activePlacement.bounds.y - activePlacement.stage.y,
        width: activePlacement.bounds.width,
        height: activePlacement.bounds.height,
      }}
    >
      <div
        style={{
          position: "absolute",
          width: activePlacement.bounds.width * activePlacement.appZoomFactor,
          height: activePlacement.bounds.height * activePlacement.appZoomFactor,
          transform: `scale(${1 / activePlacement.appZoomFactor})`,
          transformOrigin: "top left",
        }}
      >
        <GlassScene
          scene={scene}
          width={activePlacement.bounds.width * activePlacement.appZoomFactor}
          height={activePlacement.bounds.height * activePlacement.appZoomFactor}
        />
      </div>
    </div>
  ) : null;
}

function noSubscription(): () => void {
  return () => undefined;
}
