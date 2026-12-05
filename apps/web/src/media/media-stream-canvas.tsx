import type { BrowserFrameView } from "@opensteer/client/host";
import type { BrowserSurfaceId } from "@opensteer/core";
import { observeResize } from "@opensteer/shared/resizeObserver";
import { useEffect, useRef } from "react";
import { applyBrowserFrameLayout, mediaSnapshotToFrameView } from "./browser-frame-layout.js";
import type { ViewerSurfaceSnapshot, WebMediaViewerClient } from "./media-viewer-client.js";

/**
 * Mounts an off-main-thread `OffscreenCanvas` directly inside its parent
 * `.browser-frame` element (preserving `.browser-frame > canvas` CSS rules
 * and safe across React `<StrictMode>` double-invocation of effects).
 * The surface is subscribed only while its frame is on screen; remounting it subscribes again,
 * which is a failed surface's Retry.
 */
export function MediaStreamCanvas({
  allowUpscale = false,
  ariaLabel,
  className,
  mediaViewer,
  mode,
  onState,
  role,
  sessionId,
  surfaceId,
}: {
  readonly allowUpscale?: boolean;
  readonly ariaLabel?: string;
  readonly className?: string;
  readonly mediaViewer: Pick<WebMediaViewerClient, "attachCanvas">;
  readonly mode: "control" | "watch";
  readonly onState: (snapshot: ViewerSurfaceSnapshot, frame: BrowserFrameView | null) => void;
  readonly role?: string;
  readonly sessionId: string;
  readonly surfaceId: BrowserSurfaceId;
}) {
  const anchorRef = useRef<HTMLSpanElement>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const classNameRef = useRef(className);
  classNameRef.current = className;
  const onStateRef = useRef(onState);
  onStateRef.current = onState;

  useEffect(() => {
    if (canvasRef.current) {
      canvasRef.current.className = className ?? "";
    }
  }, [className]);

  useEffect(() => {
    const anchor = anchorRef.current;
    const parent = anchor?.parentElement;
    if (!anchor || !parent) return;

    const canvas = document.createElement("canvas");
    if (ariaLabel) canvas.setAttribute("aria-label", ariaLabel);
    if (role) canvas.setAttribute("role", role);
    if (classNameRef.current) canvas.className = classNameRef.current;
    canvasRef.current = canvas;
    parent.insertBefore(canvas, anchor);

    let latestFrame: BrowserFrameView | null = null;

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
      sessionId,
      surfaceId,
      mode,
      viewLongSide: readViewLongSide(),
      visible: observer === null,
      onState: (snapshot) => {
        latestFrame = mediaSnapshotToFrameView(surfaceId, snapshot);
        applyBrowserFrameLayout(canvas, latestFrame, allowUpscale);
        onStateRef.current(snapshot, latestFrame);
      },
    });
    observer?.observe(parent);

    const handleResize = () => {
      applyBrowserFrameLayout(canvas, latestFrame, allowUpscale);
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
      applyBrowserFrameLayout(canvas, null, allowUpscale);
      canvas.remove();
      if (canvasRef.current === canvas) canvasRef.current = null;
    };
  }, [allowUpscale, ariaLabel, mediaViewer, mode, role, sessionId, surfaceId]);

  return <span hidden ref={anchorRef} />;
}
