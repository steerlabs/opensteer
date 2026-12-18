import type { BrowserFrameView } from "@opensteer/client/host";
import { mediaTargetKey, type MediaSubscribeTarget } from "@opensteer/client/media";
import type { BrowserSurfaceId } from "@opensteer/core";
import type { BrowserFrameRect } from "@opensteer/shared/browserPresentation";
import { observeResize } from "@opensteer/shared/resizeObserver";
import { useEffect, useLayoutEffect, useRef } from "react";
import { useOptionalWorkspace } from "../components/workspace/workspace-context.js";
import {
  applyBrowserFrameLayout,
  mediaSnapshotToFrameView,
  posterFrameLayout,
} from "./browser-frame-layout.js";
import type {
  MediaPaintedStageBox,
  MediaSurfaceAttachment,
  MediaSurfacePresentation,
  ViewerSurfaceSnapshot,
  WebMediaViewerClient,
} from "./media-viewer-client.js";

const paintedStageBoxes = new WeakMap<HTMLCanvasElement, MediaPaintedStageBox>();

/** Exact picture rectangle in backing pixels last painted by the media worker into `canvas`. */
export function paintedStageBox(canvas: HTMLCanvasElement): MediaPaintedStageBox | null {
  return paintedStageBoxes.get(canvas) ?? null;
}

/** Records a worker-painted stage box on `canvas` (used internally and by tests). */
export function setPaintedStageBox(
  canvas: HTMLCanvasElement,
  box: MediaPaintedStageBox | null,
): void {
  if (box) paintedStageBoxes.set(canvas, box);
  else paintedStageBoxes.delete(canvas);
}

/** Coalesces remote stream resolution changes during active drag/window resize. */
const resizeDebounceMs = 180;
const defaultStageBackground = "#0b0b0c";

function readStageBackground(parent: HTMLElement): string {
  if (typeof getComputedStyle !== "function") return defaultStageBackground;
  const color = getComputedStyle(parent).backgroundColor?.trim();
  if (!color || color === "transparent" || color === "rgba(0, 0, 0, 0)")
    return defaultStageBackground;
  return color;
}

function sameStageSurface(
  left: MediaSurfacePresentation | null,
  right: MediaSurfacePresentation | null,
): boolean {
  if (left === right) return true;
  if (!left || !right) return false;
  return (
    left.width === right.width &&
    left.height === right.height &&
    left.dpr === right.dpr &&
    left.allowUpscale === right.allowUpscale &&
    left.background === right.background
  );
}

/**
 * Mounts an off-main-thread `OffscreenCanvas` directly inside its parent element, for any media
 * target: a browser tab (inside its `.browser-frame`, preserving `.browser-frame > canvas` CSS
 * rules and its layout), or a Mac window or phone screen by its display source (fitted by its
 * `className`). Safe across React `<StrictMode>` double-invocation of effects.
 * The target is subscribed only while its frame is on screen; remounting it subscribes again,
 * which is a failed target's Retry. Every state reports the picture drawn (`drawnMediaPicture`),
 * and for a browser tab its `BrowserFrameView`.
 */
export function MediaStreamCanvas({
  allowUpscale = false,
  ariaLabel,
  className,
  followsStage = false,
  foreground,
  mediaViewer,
  mode,
  onState,
  role,
  stagePresentation = false,
  target,
  zoomScale = 1,
}: {
  readonly allowUpscale?: boolean;
  readonly ariaLabel?: string;
  readonly className?: string;
  /**
   * When true, the remote page follows this stage's aspect so stream resolution demand is
   * computed directly from the stage rather than lagging behind the previous picture's fitted box.
   */
  readonly followsStage?: boolean;
  /** Selected foreground surfaces can start before the first intersection report. */
  readonly foreground?: boolean | undefined;
  readonly mediaViewer: Pick<WebMediaViewerClient, "attachCanvas">;
  readonly mode: "control" | "watch";
  /** `frame` is a browser tab's picture geometry; null for a display target. */
  readonly onState: (snapshot: ViewerSurfaceSnapshot, frame: BrowserFrameView | null) => void;
  readonly role?: string;
  /**
   * When true, size the worker OffscreenCanvas backing to stage device pixels and let the worker
   * letterbox atomically inside `drawImage` so coded resolution changes never reallocate the canvas.
   */
  readonly stagePresentation?: boolean;
  readonly target: MediaSubscribeTarget;
  readonly zoomScale?: number;
}) {
  const layoutPhase = useOptionalWorkspace()?.layout ?? null;
  const anchorRef = useRef<HTMLSpanElement>(null);
  const updateRef = useRef<(() => void) | null>(null);
  const reportedZoom = useRef(zoomScale);
  const reportSizeRef = useRef<(() => void) | null>(null);
  const presentation = useRef({
    allowUpscale,
    ariaLabel,
    className,
    followsStage,
    foreground,
    role,
    stagePresentation,
  });
  presentation.current = {
    allowUpscale,
    ariaLabel,
    className,
    followsStage,
    foreground,
    role,
    stagePresentation,
  };
  const onStateRef = useRef(onState);
  onStateRef.current = onState;
  // Subscribed by what it names, not by the object a render passed.
  const targetRef = useRef(target);
  targetRef.current = target;
  const targetKey = mediaTargetKey(target);

  useLayoutEffect(() => {
    const anchor = anchorRef.current;
    const parent = anchor?.parentElement;
    if (!anchor || !parent) return;
    const current = targetRef.current;
    const surfaceId = current.kind === "browser" ? (current.surfaceId as BrowserSurfaceId) : null;

    const canvas = document.createElement("canvas");
    parent.insertBefore(canvas, anchor);

    let latestFrame: BrowserFrameView | null = null;
    let displayedRect: BrowserFrameRect | null = null;
    const layout = () => {
      if (surfaceId !== null && (latestFrame || displayedRect))
        displayedRect = applyBrowserFrameLayout(
          canvas,
          latestFrame,
          presentation.current.allowUpscale,
        );
    };

    const readViewLongSide = (): number => {
      const box = presentation.current.followsStage
        ? parent.getBoundingClientRect()
        : (displayedRect ?? parent.getBoundingClientRect());
      const dpr = window.devicePixelRatio || 1;
      const side = Math.round(
        Math.max(box.width, box.height) * dpr * Math.max(1, reportedZoom.current),
      );
      return Math.max(256, Math.min(4_096, side));
    };
    const readStageSurface = (): MediaSurfacePresentation | null => {
      if (!presentation.current.stagePresentation) return null;
      const bounds = parent.getBoundingClientRect();
      const width = parent.clientWidth || bounds.width;
      const height = parent.clientHeight || bounds.height;
      if (!(width > 0 && height > 0)) return null;
      const baseDpr = window.devicePixelRatio || 1;
      const zoomedDpr = baseDpr * Math.max(1, reportedZoom.current);
      const maxSide = Math.max(width, height);
      const dpr = maxSide * zoomedDpr > 4_096 ? 4_096 / maxSide : zoomedDpr;
      return {
        width,
        height,
        dpr,
        allowUpscale: presentation.current.allowUpscale,
        background: readStageBackground(parent),
      };
    };
    let attachment: MediaSurfaceAttachment | undefined;
    let reportedSide = readViewLongSide();
    let reportedSurface = readStageSurface();
    let resizeTimer: ReturnType<typeof setTimeout> | null = null;
    const clearResizeTimer = () => {
      if (resizeTimer !== null) {
        clearTimeout(resizeTimer);
        resizeTimer = null;
      }
    };
    const syncSurface = () => {
      if (!attachment) return;
      const next = readStageSurface();
      canvas.toggleAttribute(
        "data-stage-canvas",
        next !== null && typeof attachment.setSurface === "function",
      );
      if (sameStageSurface(reportedSurface, next)) return;
      reportedSurface = next;
      attachment.setSurface?.(next);
    };
    const reportSize = () => {
      if (!attachment) return;
      const side = readViewLongSide();
      if (side === reportedSide) return;
      reportedSide = side;
      attachment.resize(side);
    };
    const scheduleReportSize = () => {
      clearResizeTimer();
      resizeTimer = setTimeout(() => {
        resizeTimer = null;
        if (layoutPhase && layoutPhase.get() !== "settled") return;
        reportSize();
      }, resizeDebounceMs);
    };
    reportSizeRef.current = () => {
      clearResizeTimer();
      syncSurface();
      reportSize();
    };

    let intersecting: boolean | undefined;
    const observer =
      typeof IntersectionObserver === "function"
        ? new IntersectionObserver((entries) => {
            const entry = entries.at(-1);
            if (!entry || !attachment) return;
            intersecting = entry.isIntersecting;
            syncVisibility();
          })
        : null;
    const isVisible = () => {
      const { foreground } = presentation.current;
      if (foreground === false || document.hidden || intersecting === false) return false;
      if (foreground !== true) return intersecting ?? observer === null;
      const bounds = parent.getBoundingClientRect();
      return bounds.width > 0 && bounds.height > 0;
    };
    let visible = isVisible();
    const syncVisibility = () => {
      const next = isVisible();
      if (visible === next) return;
      visible = next;
      if (visible) reportSizeRef.current?.();
      attachment?.setVisible(visible);
    };
    updateRef.current = () => {
      const { ariaLabel, role, className } = presentation.current;
      if (ariaLabel) canvas.setAttribute("aria-label", ariaLabel);
      else canvas.removeAttribute("aria-label");
      if (role) canvas.setAttribute("role", role);
      else canvas.removeAttribute("role");
      if (canvas.className !== (className ?? "")) canvas.className = className ?? "";
      layout();
      syncSurface();
      if (resizeTimer === null && (!layoutPhase || layoutPhase.get() === "settled")) reportSize();
      syncVisibility();
    };
    let detached = false;
    attachment = mediaViewer.attachCanvas(canvas, {
      target: current,
      mode,
      viewLongSide: reportedSide,
      visible,
      ...(reportedSurface !== null ? { surface: reportedSurface } : {}),
      onState: (snapshot) => {
        if (detached) return;
        setPaintedStageBox(canvas, snapshot.stageBox ?? null);
        canvas.toggleAttribute(
          "data-point-frame",
          snapshot.picture === "frame" && !snapshot.stale && snapshot.phase !== "protected",
        );
        const frame = surfaceId === null ? null : mediaSnapshotToFrameView(surfaceId, snapshot);
        latestFrame = frame ?? (surfaceId === null ? null : posterFrameLayout(surfaceId, snapshot));
        layout();
        // Never cancel an active resize debounce or flush mid-drag resolution from onState:
        // let the trailing debounce / layout settle commit one clean target size.
        if (resizeTimer === null && (!layoutPhase || layoutPhase.get() === "settled")) {
          reportSize();
        }
        onStateRef.current(snapshot, frame);
      },
    });
    canvas.toggleAttribute(
      "data-stage-canvas",
      reportedSurface !== null && typeof attachment.setSurface === "function",
    );
    // A source can report the initial picture synchronously during attachment.
    updateRef.current();
    observer?.observe(parent);
    document.addEventListener("visibilitychange", syncVisibility);

    // During drag/window resize, CSS or the stage canvas scales the existing frame immediately while
    // remote resolution requests coalesce onto a trailing debounce (flushed immediately on settle).
    const handleResize = () => {
      layout();
      syncSurface();
      syncVisibility();
      scheduleReportSize();
    };
    const stopResize = observeResize([parent], handleResize);

    const stopPhase =
      layoutPhase?.subscribe(() => {
        if (layoutPhase.get() === "settled") {
          clearResizeTimer();
          layout();
          syncSurface();
          reportSize();
        }
      }) ?? (() => undefined);

    let dprQuery: MediaQueryList | null = null;
    const watchDpr = () => {
      dprQuery?.removeEventListener("change", onDprChange);
      if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
      dprQuery = window.matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`);
      dprQuery.addEventListener("change", onDprChange);
    };
    const onDprChange = () => {
      watchDpr();
      layout();
      syncSurface();
      clearResizeTimer();
      reportSize();
    };
    watchDpr();

    const themeObserver =
      typeof MutationObserver === "function" && typeof document !== "undefined"
        ? new MutationObserver(() => syncSurface())
        : null;
    if (themeObserver && document.documentElement) {
      themeObserver.observe(document.documentElement, {
        attributes: true,
        attributeFilter: ["class", "data-theme", "style"],
      });
    }

    return () => {
      detached = true;
      document.removeEventListener("visibilitychange", syncVisibility);
      clearResizeTimer();
      stopPhase();
      stopResize();
      themeObserver?.disconnect();
      observer?.disconnect();
      dprQuery?.removeEventListener("change", onDprChange);
      attachment?.detach();
      attachment = undefined;
      reportSizeRef.current = null;
      updateRef.current = null;
      if (surfaceId !== null) applyBrowserFrameLayout(canvas, null);
      setPaintedStageBox(canvas, null);
      canvas.remove();
    };
  }, [layoutPhase, mediaViewer, mode, targetKey]);

  useLayoutEffect(
    () => updateRef.current?.(),
    [allowUpscale, ariaLabel, className, followsStage, foreground, role, stagePresentation],
  );

  useEffect(() => {
    if (zoomScale === reportedZoom.current) return;
    const timer = setTimeout(() => {
      reportedZoom.current = zoomScale;
      reportSizeRef.current?.();
    }, 150);
    return () => clearTimeout(timer);
  }, [zoomScale]);

  return <span hidden ref={anchorRef} />;
}
