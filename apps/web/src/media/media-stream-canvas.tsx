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
  foreground,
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
  /** Selected foreground surfaces can start before the first intersection report. */
  readonly foreground?: boolean | undefined;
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
  const updateRef = useRef<(() => void) | null>(null);
  const reportedZoom = useRef(zoomScale);
  const reportSizeRef = useRef<(() => void) | null>(null);
  const presentation = useRef({ allowUpscale, ariaLabel, className, foreground, role });
  presentation.current = { allowUpscale, ariaLabel, className, foreground, role };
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
      reportSize();
      syncVisibility();
    };
    let detached = false;
    attachment = mediaViewer.attachCanvas(canvas, {
      target: current,
      mode,
      viewLongSide: reportedSide,
      visible,
      onState: (snapshot) => {
        if (detached) return;
        canvas.toggleAttribute(
          "data-point-frame",
          snapshot.picture === "frame" && !snapshot.stale && snapshot.phase !== "protected",
        );
        const frame = surfaceId === null ? null : mediaSnapshotToFrameView(surfaceId, snapshot);
        latestFrame = frame ?? (surfaceId === null ? null : posterFrameLayout(surfaceId, snapshot));
        layout();
        clearResizeTimer();
        reportSize();
        onStateRef.current(snapshot, frame);
      },
    });
    // A source can report the initial picture synchronously during attachment.
    updateRef.current();
    observer?.observe(parent);
    document.addEventListener("visibilitychange", syncVisibility);

    // During drag/window resize, CSS scales the existing canvas at 120fps immediately while
    // remote resolution requests coalesce onto a trailing debounce (flushed immediately on settle).
    const handleResize = () => {
      layout();
      syncVisibility();
      scheduleReportSize();
    };
    const stopResize = observeResize([parent], handleResize);

    const stopPhase =
      layoutPhase?.subscribe(() => {
        if (layoutPhase.get() === "settled") {
          clearResizeTimer();
          layout();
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
      clearResizeTimer();
      reportSize();
    };
    watchDpr();

    return () => {
      detached = true;
      document.removeEventListener("visibilitychange", syncVisibility);
      clearResizeTimer();
      stopPhase();
      stopResize();
      observer?.disconnect();
      dprQuery?.removeEventListener("change", onDprChange);
      attachment?.detach();
      attachment = undefined;
      reportSizeRef.current = null;
      updateRef.current = null;
      if (surfaceId !== null) applyBrowserFrameLayout(canvas, null);
      canvas.remove();
    };
  }, [layoutPhase, mediaViewer, mode, targetKey]);

  useLayoutEffect(
    () => updateRef.current?.(),
    [allowUpscale, ariaLabel, className, foreground, role],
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
