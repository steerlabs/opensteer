import type { BrowserFrameView } from "@opensteer/client/host";
import { mediaTargetKey, type MediaSubscribeTarget } from "@opensteer/client/media";
import type { BrowserSurfaceId } from "@opensteer/core";
import type { BrowserFrameRect } from "@opensteer/shared/browserPresentation";
import { observeResize } from "@opensteer/shared/resizeObserver";
import { useEffect, useRef } from "react";
import { useOptionalWorkspace } from "../components/workspace/workspace-context.js";
import { applyBrowserFrameLayout, mediaSnapshotToFrameView } from "./browser-frame-layout.js";
import type {
  MediaSurfaceAttachment,
  ViewerSurfaceSnapshot,
  WebMediaViewerClient,
} from "./media-viewer-client.js";

/** Coalesces remote stream resolution changes during active drag/window resize. */
const resizeDebounceMs = 120;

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
  mediaViewer,
  mode,
  onState,
  role,
  target,
  zoomScale = 1,
}: {
  readonly allowUpscale?: boolean;
  readonly ariaLabel?: string;
  readonly className?: string;
  readonly mediaViewer: Pick<WebMediaViewerClient, "attachCanvas">;
  readonly mode: "control" | "watch";
  /** `frame` is a browser tab's picture geometry; null for a display target. */
  readonly onState: (snapshot: ViewerSurfaceSnapshot, frame: BrowserFrameView | null) => void;
  readonly role?: string;
  readonly target: MediaSubscribeTarget;
  readonly zoomScale?: number;
}) {
  const layoutPhase = useOptionalWorkspace()?.layout ?? null;
  const anchorRef = useRef<HTMLSpanElement>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const reportedZoom = useRef(zoomScale);
  const reportSizeRef = useRef<(() => void) | null>(null);
  const classNameRef = useRef(className);
  classNameRef.current = className;
  const onStateRef = useRef(onState);
  onStateRef.current = onState;
  // Subscribed by what it names, not by the object a render passed.
  const targetRef = useRef(target);
  targetRef.current = target;
  const targetKey = mediaTargetKey(target);

  useEffect(() => {
    if (canvasRef.current) {
      canvasRef.current.className = className ?? "";
    }
  }, [className]);

  useEffect(() => {
    const anchor = anchorRef.current;
    const parent = anchor?.parentElement;
    if (!anchor || !parent) return;
    const current = targetRef.current;
    const surfaceId = current.kind === "browser" ? (current.surfaceId as BrowserSurfaceId) : null;

    const canvas = document.createElement("canvas");
    if (ariaLabel) canvas.setAttribute("aria-label", ariaLabel);
    if (role) canvas.setAttribute("role", role);
    if (classNameRef.current) canvas.className = classNameRef.current;
    canvasRef.current = canvas;
    parent.insertBefore(canvas, anchor);

    let latestFrame: BrowserFrameView | null = null;
    let displayedRect: BrowserFrameRect | null = null;
    const layout = () => {
      if (surfaceId !== null)
        displayedRect = applyBrowserFrameLayout(canvas, latestFrame, allowUpscale);
    };

    const readViewLongSide = (): number => {
      const { width, height } = displayedRect ?? parent.getBoundingClientRect();
      const dpr = window.devicePixelRatio || 1;
      const side = Math.round(Math.max(width, height) * dpr * Math.max(1, reportedZoom.current));
      return Math.max(256, Math.min(4_096, side));
    };
    let attachment: MediaSurfaceAttachment | undefined;
    let reportedSide = readViewLongSide();
    let resizeTimer: ReturnType<typeof setTimeout> | null = null;
    const clearResizeTimer = () => {
      if (resizeTimer !== null) {
        clearTimeout(resizeTimer);
        resizeTimer = null;
      }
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
        reportSize();
      }, resizeDebounceMs);
    };
    reportSizeRef.current = () => {
      clearResizeTimer();
      reportSize();
    };

    // Starts hidden where visibility is observable: the first report subscribes an on-screen surface.
    const observer =
      typeof IntersectionObserver === "function"
        ? new IntersectionObserver((entries) => {
            const entry = entries.at(-1);
            if (entry) attachment?.setVisible(entry.isIntersecting);
          })
        : null;
    attachment = mediaViewer.attachCanvas(canvas, {
      target: current,
      mode,
      viewLongSide: reportedSide,
      visible: observer === null,
      onState: (snapshot) => {
        canvas.toggleAttribute(
          "data-point-frame",
          snapshot.picture === "frame" && !snapshot.stale && snapshot.phase !== "protected",
        );
        latestFrame = surfaceId === null ? null : mediaSnapshotToFrameView(surfaceId, snapshot);
        layout();
        clearResizeTimer();
        reportSize();
        onStateRef.current(snapshot, latestFrame);
      },
    });
    // A source can report the initial picture synchronously during attachment.
    reportSize();
    observer?.observe(parent);

    // During drag/window resize, CSS scales the existing canvas at 120fps immediately while
    // remote resolution requests coalesce onto a trailing debounce (flushed immediately on settle).
    const handleResize = () => {
      layout();
      scheduleReportSize();
    };
    const stopResize = observeResize([parent], handleResize);

    let wasDragging = layoutPhase?.get() === "dragging";
    const stopPhase =
      layoutPhase?.subscribe(() => {
        const dragging = layoutPhase.get() === "dragging";
        if (wasDragging && !dragging) {
          clearResizeTimer();
          layout();
          reportSize();
        }
        wasDragging = dragging;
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
      clearResizeTimer();
      reportSize();
    };
    watchDpr();

    return () => {
      clearResizeTimer();
      stopPhase();
      stopResize();
      observer?.disconnect();
      dprQuery?.removeEventListener("change", onDprChange);
      attachment?.detach();
      attachment = undefined;
      reportSizeRef.current = null;
      latestFrame = null;
      layout();
      canvas.remove();
      if (canvasRef.current === canvas) canvasRef.current = null;
    };
  }, [allowUpscale, ariaLabel, layoutPhase, mediaViewer, mode, role, targetKey]);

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
