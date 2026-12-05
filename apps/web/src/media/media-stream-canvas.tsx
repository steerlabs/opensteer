import type { BrowserFrameView } from "@opensteer/client/host";
import { mediaTargetKey, type MediaSubscribeTarget } from "@opensteer/client/media";
import type { BrowserSurfaceId } from "@opensteer/core";
import { observeResize } from "@opensteer/shared/resizeObserver";
import { useEffect, useRef } from "react";
import { applyBrowserFrameLayout, mediaSnapshotToFrameView } from "./browser-frame-layout.js";
import type { ViewerSurfaceSnapshot, WebMediaViewerClient } from "./media-viewer-client.js";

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
}) {
  const anchorRef = useRef<HTMLSpanElement>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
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
    const layout = () => {
      if (surfaceId !== null) applyBrowserFrameLayout(canvas, latestFrame, allowUpscale);
    };

    const readViewLongSide = (): number => {
      const rect = parent.getBoundingClientRect();
      const dpr = typeof window !== "undefined" ? window.devicePixelRatio || 1 : 1;
      const side = Math.round(Math.max(rect.width, rect.height) * dpr);
      return Math.max(256, Math.min(4_096, side || 1_280));
    };

    // Starts hidden where visibility is observable: the first report subscribes an on-screen surface.
    const observer =
      typeof IntersectionObserver === "function"
        ? new IntersectionObserver((entries) => {
            const entry = entries.at(-1);
            if (entry) attachment.setVisible(entry.isIntersecting);
          })
        : null;
    const attachment = mediaViewer.attachCanvas(canvas, {
      target: current,
      mode,
      viewLongSide: readViewLongSide(),
      visible: observer === null,
      onState: (snapshot) => {
        latestFrame = surfaceId === null ? null : mediaSnapshotToFrameView(surfaceId, snapshot);
        layout();
        onStateRef.current(snapshot, latestFrame);
      },
    });
    observer?.observe(parent);

    const handleResize = () => {
      layout();
      attachment.resize(readViewLongSide());
    };
    const stopResize = observeResize([parent], handleResize);

    let dprQuery: MediaQueryList | null = null;
    const watchDpr = () => {
      dprQuery?.removeEventListener("change", onDprChange);
      if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
      dprQuery = window.matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`);
      dprQuery.addEventListener("change", onDprChange);
    };
    const onDprChange = () => {
      watchDpr();
      handleResize();
    };
    watchDpr();

    return () => {
      stopResize();
      observer?.disconnect();
      dprQuery?.removeEventListener("change", onDprChange);
      attachment.detach();
      latestFrame = null;
      layout();
      canvas.remove();
      if (canvasRef.current === canvas) canvasRef.current = null;
    };
  }, [allowUpscale, ariaLabel, mediaViewer, mode, role, targetKey]);

  return <span hidden ref={anchorRef} />;
}
