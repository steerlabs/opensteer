import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import {
  namedPlacePart,
  pointPixels,
  readPlacePart,
  shownPage,
  type PointBox,
  type PointPosition,
} from "@opensteer/client/composer-shelf";
import type { PlaceItem } from "@opensteer/client/host";
import type { PlaceContentPart } from "@opensteer/core";
import { paintedStageBox } from "../../media/media-stream-canvas.js";
import { useShell } from "../app-shell.js";
import { Icon } from "../icon.js";
import { useNativeBrowserOverlay } from "../native-browser-overlays.js";
import { usePopUps } from "../pop-up.js";
import { WindowLayer } from "../window-layer.js";
import { usePoint } from "./point.js";
import type { Picked } from "./submit.js";

interface StagePictureCrop {
  readonly fx: number;
  readonly fy: number;
  readonly fw: number;
  readonly fh: number;
  readonly backingWidth: number;
  readonly backingHeight: number;
}

interface Frame {
  /** The picture as it was when the person pressed Point: never the live one. */
  canvas: HTMLCanvasElement;
  /** The live picture it was taken from, whose box the frozen one sits on. */
  live: HTMLCanvasElement;
  /** Normalized content sub-rect when the live canvas includes worker-drawn letterbox bars. */
  crop: StagePictureCrop | null;
  fit: string;
  position: string;
  place: Promise<PlaceContentPart | null>;
  label: string;
  open: (pick: Picked) => void;
}

interface Geometry {
  /** The frozen picture's box on screen. */
  readonly rect: PointBox;
  /** Where its pixels are drawn inside that box, after `object-fit`. */
  readonly shown: PointBox;
}

/** A crop is pre-scaled to what a model reads well, and what a message can carry. */
const maxLongSide = 1440;
const maxPixelCount = 1_150_000;
const jpegQuality = 0.82;
const jpegFallbackQuality = 0.55;
const jpegTargetBytes = 450_000;

const liveFrame = (stage: HTMLElement | null) => {
  const live = stage?.querySelector<HTMLCanvasElement>("canvas[data-point-frame]");
  return live && live.width && live.height && live.getClientRects().length ? live : null;
};

function clampUnit(value: number): number {
  return Math.max(0, Math.min(1, value));
}

/**
 * Reads the exact backing-pixel picture rectangle last painted by the media worker into `live`.
 * Because this comes directly from the worker's last paint (never async main-thread CSS vars),
 * it stays atomic with `live`'s pixels during resizes and never matches non-stage/mock canvases.
 */
function stagePictureCrop(live: HTMLCanvasElement): StagePictureCrop | null {
  const box = paintedStageBox(live);
  if (
    !box ||
    !(box.backingWidth > 0 && box.backingHeight > 0) ||
    live.width !== box.backingWidth ||
    live.height !== box.backingHeight
  ) {
    return null;
  }
  const fx = clampUnit(box.x / box.backingWidth);
  const fy = clampUnit(box.y / box.backingHeight);
  const fw = Math.min(clampUnit(box.width / box.backingWidth), 1 - fx);
  const fh = Math.min(clampUnit(box.height / box.backingHeight), 1 - fy);
  if (!(fw > 0 && fh > 0)) return null;
  if (fx <= 0.001 && fy <= 0.001 && fw >= 0.999 && fh >= 0.999) return null;
  return { fx, fy, fw, fh, backingWidth: live.width, backingHeight: live.height };
}

/** Use only the picture presented by this stage. A transferred canvas is a
 * valid drawImage source, even though only its worker can get its context. */
export function freezeFrame(stage: HTMLElement | null) {
  const live = liveFrame(stage);
  if (!live) return null;
  const crop = stagePictureCrop(live);
  const sx = crop ? Math.round(crop.fx * live.width) : 0;
  const sy = crop ? Math.round(crop.fy * live.height) : 0;
  const sw = crop
    ? Math.max(1, Math.min(live.width - sx, Math.round(crop.fw * live.width)))
    : live.width;
  const sh = crop
    ? Math.max(1, Math.min(live.height - sy, Math.round(crop.fh * live.height)))
    : live.height;
  const frame = document.createElement("canvas");
  frame.width = sw;
  frame.height = sh;
  const context = frame.getContext("2d", { alpha: false });
  if (!context) return null;
  context.drawImage(live, sx, sy, sw, sh, 0, 0, sw, sh);
  return frame;
}

function axis(token: string | undefined, free: number): number {
  if (!token || token === "center") return free / 2;
  if (token.endsWith("%")) return (Number.parseFloat(token) / 100) * free;
  if (token.endsWith("px")) return Number.parseFloat(token);
  if (token === "left" || token === "top") return 0;
  if (token === "right" || token === "bottom") return free;
  return free / 2;
}

/** The box a picture's pixels fill inside its element, as `object-fit` lays them out. */
function shownBox(rect: PointBox, image: HTMLCanvasElement, fit: string, position: string) {
  if (fit === "fill" || !image.width || !image.height) return rect;
  const sx = rect.width / image.width;
  const sy = rect.height / image.height;
  const scale =
    fit === "cover"
      ? Math.max(sx, sy)
      : fit === "none"
        ? 1
        : fit === "scale-down"
          ? Math.min(1, sx, sy)
          : Math.min(sx, sy);
  const width = image.width * scale;
  const height = image.height * scale;
  const [px, py] = position.trim().split(/\s+/u);
  return {
    x: rect.x + axis(px, rect.width - width),
    y: rect.y + axis(py, rect.height - height),
    width,
    height,
  };
}

const toJpeg = (canvas: OffscreenCanvas | HTMLCanvasElement, quality: number) =>
  "convertToBlob" in canvas
    ? canvas.convertToBlob({ type: "image/jpeg", quality })
    : new Promise<Blob>((resolve, reject) =>
        canvas.toBlob(
          (blob) => (blob ? resolve(blob) : reject(new Error("No image"))),
          "image/jpeg",
          quality,
        ),
      );

/** Crops, scales down only what a model would not read anyway, and encodes off the page. */
async function encodeCrop(source: HTMLCanvasElement, box: PointBox): Promise<Blob> {
  const scale = Math.min(
    1,
    maxLongSide / Math.max(box.width, box.height),
    Math.sqrt(maxPixelCount / (box.width * box.height)),
  );
  const width = Math.max(1, Math.round(box.width * scale));
  const height = Math.max(1, Math.round(box.height * scale));
  const canvas =
    typeof OffscreenCanvas === "function"
      ? new OffscreenCanvas(width, height)
      : Object.assign(document.createElement("canvas"), { width, height });
  try {
    const context = canvas.getContext("2d", { alpha: false }) as
      CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null;
    if (!context) throw new Error("No context");
    context.imageSmoothingQuality = "high";
    context.drawImage(source, box.x, box.y, box.width, box.height, 0, 0, width, height);
    const image = await toJpeg(canvas, jpegQuality);
    return image.size > jpegTargetBytes ? await toJpeg(canvas, jpegFallbackQuality) : image;
  } finally {
    canvas.width = 0;
    canvas.height = 0;
  }
}

function releaseCanvas(canvas: HTMLCanvasElement) {
  canvas.width = 0;
  canvas.height = 0;
}

export function ViewerPoint({
  stage,
  place,
  documentId,
}: {
  stage: RefObject<HTMLElement | null>;
  place: PlaceItem;
  documentId?: string | undefined;
}) {
  const open = usePoint();
  const { hostClient } = useShell();
  const popUps = usePopUps();
  const [frame, setFrame] = useState<Frame | null>(null);
  const closeFrame = useCallback(() => {
    setFrame((current) => {
      if (current) releaseCanvas(current.canvas);
      return null;
    });
  }, []);
  // Turned off mid-selection: the frozen frame goes, and with it the overlay.
  useEffect(() => {
    if (!open) closeFrame();
  }, [open, closeFrame]);
  // Over a native browser view, the selection draws only once the view steps back.
  const ready = useNativeBrowserOverlay(Boolean(open && frame), undefined, "viewer-point");
  if (!open) return null;
  const pick = () => {
    try {
      const live = liveFrame(stage.current);
      const canvas = freezeFrame(stage.current);
      if (!live || !canvas) throw new Error("No picture");
      const crop = stagePictureCrop(live);
      const style = getComputedStyle(live);
      // Only a matching, already viewed document may accompany its image.
      // A navigation can never substitute a new page or silently activate one.
      const reference =
        place.kind !== "page"
          ? Promise.resolve(namedPlacePart(place))
          : documentId && shownPage(hostClient, place)
            ? readPlacePart(hostClient, place)
                .then((part) =>
                  part.type === "browser-page" && part.documentId === documentId ? part : null,
                )
                .catch(() => null)
            : Promise.resolve(null);
      const label =
        place.kind === "page"
          ? "Browser"
          : place.kind === "window"
            ? (place.tab.appName ?? "Window")
            : "Phone";
      setFrame((previous) => {
        if (previous) releaseCanvas(previous.canvas);
        return {
          canvas,
          live,
          crop,
          fit: style.objectFit || "contain",
          position: style.objectPosition || "50% 50%",
          label,
          place: reference,
          open,
        };
      });
    } catch {
      popUps.failed("Wait for a live picture, then try again.");
    }
  };
  return (
    <>
      <button
        type="button"
        className="icon-btn"
        aria-label="Point and ask"
        title="Point and ask"
        onClick={pick}
      >
        <Icon name="point" />
      </button>
      {frame && ready ? (
        <WindowLayer>
          <Region frame={frame} close={closeFrame} />
        </WindowLayer>
      ) : null}
    </>
  );
}

/** Rounds to the screen's pixel grid, so the scrim's quads meet without seams. */
const snap = (value: number, ratio: number) => Math.round(value * ratio) / ratio;

function Region({ frame, close }: { frame: Frame; close: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const picture = useRef<HTMLDivElement>(null);
  const box = useRef<HTMLDivElement>(null);
  const size = useRef<HTMLDivElement>(null);
  const hud = useRef<HTMLDivElement>(null);
  const scrims = useRef<(HTMLDivElement | null)[]>([]);
  const geometry = useRef<Geometry | null>(null);
  const drag = useRef<{ start: PointPosition; end: PointPosition; pointer: number } | null>(null);
  const frameRequest = useRef(0);
  const [busy, setBusy] = useState(false);
  const popUps = usePopUps();

  /** Reads the screen once: on open, on resize, and when a drag starts. Never per move. */
  const measure = () => {
    const host = picture.current;
    if (!host) return null;
    const live = frame.live.isConnected && frame.live.getClientRects().length ? frame.live : null;
    const source = (live ?? host).getBoundingClientRect();
    const rawRect = { x: source.left, y: source.top, width: source.width, height: source.height };
    let rect = rawRect;
    let shown: PointBox;
    if (live && frame.crop) {
      const liveShown = shownBox(rawRect, live, frame.fit, frame.position);
      const sameBacking =
        live.width === frame.crop.backingWidth && live.height === frame.crop.backingHeight;
      rect = sameBacking
        ? {
            x: liveShown.x + frame.crop.fx * liveShown.width,
            y: liveShown.y + frame.crop.fy * liveShown.height,
            width: frame.crop.fw * liveShown.width,
            height: frame.crop.fh * liveShown.height,
          }
        : liveShown;
      shown = shownBox(rect, frame.canvas, "contain", "50% 50%");
    } else {
      shown = shownBox(rect, frame.canvas, frame.fit, frame.position);
    }
    if (live) {
      host.style.transform = `translate3d(${rect.x}px, ${rect.y}px, 0)`;
      host.style.width = `${rect.width}px`;
      host.style.height = `${rect.height}px`;
    }
    const measured = { rect, shown };
    geometry.current = measured;
    const bar = hud.current;
    if (bar) {
      bar.style.setProperty("--frame-x", `${rect.x + rect.width / 2}px`);
      bar.style.setProperty("--frame-top", `${rect.y}px`);
      bar.style.setProperty("--frame-bottom", `${rect.y + rect.height}px`);
    }
    return measured;
  };

  /** Transforms only: four scrim quads, the ring and the size, in one frame. */
  const paint = () => {
    frameRequest.current = 0;
    const held = drag.current;
    const fixed = geometry.current;
    const ring = box.current;
    const badge = size.current;
    if (!fixed || !ring || !badge) return null;
    const { rect, shown } = fixed;
    const pixels = held ? pointPixels(held.start, held.end, shown, frame.canvas) : null;
    const ratio = window.devicePixelRatio || 1;
    const quads: [number, number, number, number][] = [];
    if (pixels) {
      const kx = shown.width / frame.canvas.width;
      const ky = shown.height / frame.canvas.height;
      const x = snap(shown.x - rect.x + pixels.x * kx, ratio);
      const y = snap(shown.y - rect.y + pixels.y * ky, ratio);
      const w = snap(pixels.width * kx, ratio);
      const h = snap(pixels.height * ky, ratio);
      quads.push(
        [0, 0, rect.width, y],
        [0, y + h, rect.width, rect.height - y - h],
        [0, y, x, h],
        [x + w, y, rect.width - x - w, h],
      );
      ring.style.transform = `translate3d(${x}px, ${y}px, 0)`;
      ring.style.width = `${w}px`;
      ring.style.height = `${h}px`;
      ring.hidden = false;
      const label = `${pixels.width} × ${pixels.height}`;
      if (badge.textContent !== label) badge.textContent = label;
      // Under the ring's trailing corner; inside it when the frame ends first.
      const below = y + h + 6 + 22 <= rect.height;
      badge.style.transform = `translate3d(${Math.max(x + w, 64)}px, ${
        below ? y + h + 6 : Math.max(0, y + h - 28)
      }px, 0) translateX(-100%)`;
      badge.hidden = false;
    } else {
      ring.hidden = true;
      badge.hidden = true;
    }
    scrims.current.forEach((quad, index) => {
      if (!quad) return;
      const [x, y, w, h] = quads[index] ?? [0, 0, 0, 0];
      quad.style.transform = `translate3d(${x}px, ${y}px, 0) scale(${Math.max(0, w)}, ${Math.max(0, h)})`;
    });
    // Out of the pointer's way: the bar moves to the frame's foot near its top.
    const bar = hud.current;
    if (bar && held) {
      const edge = held.end.y - rect.y < 72 ? "bottom" : "top";
      if (bar.dataset["edge"] !== edge) bar.dataset["edge"] = edge;
    }
    return pixels;
  };

  const schedule = () => {
    if (frameRequest.current === 0) frameRequest.current = requestAnimationFrame(paint);
  };

  useLayoutEffect(() => {
    const node = dialog.current!;
    const host = picture.current!;
    const canvas = frame.canvas;
    canvas.className = "point-region__canvas";
    canvas.style.objectFit = frame.crop ? "contain" : frame.fit;
    canvas.style.objectPosition = frame.crop ? "50% 50%" : frame.position;
    host.prepend(canvas);
    node.showModal();
    measure();
    paint();
    const onResize = () => {
      measure();
      schedule();
    };
    window.addEventListener("resize", onResize);
    const observer = typeof ResizeObserver === "function" ? new ResizeObserver(onResize) : null;
    observer?.observe(frame.live);
    return () => {
      window.removeEventListener("resize", onResize);
      observer?.disconnect();
      if (frameRequest.current !== 0) cancelAnimationFrame(frameRequest.current);
      frameRequest.current = 0;
      node.close();
      canvas.remove();
    };
    // `measure`, `paint` and `schedule` read only refs and `frame`.
  }, [frame]);

  const cancelDrag = () => {
    drag.current = null;
    paint();
  };

  const finish = async (event: React.PointerEvent) => {
    const held = drag.current;
    if (!held || event.pointerId !== held.pointer) return;
    held.end = { x: event.clientX, y: event.clientY };
    if (frameRequest.current !== 0) cancelAnimationFrame(frameRequest.current);
    const pixels = paint();
    drag.current = null;
    if (!pixels || pixels.width < 4 || pixels.height < 4) {
      paint();
      return;
    }
    setBusy(true);
    const ring = box.current;
    if (ring) {
      delete ring.dataset["flash"];
      void ring.offsetWidth;
      ring.dataset["flash"] = "";
    }
    try {
      const [image, place] = await Promise.all([encodeCrop(frame.canvas, pixels), frame.place]);
      if (dialog.current?.open)
        frame.open({
          id: crypto.randomUUID(),
          label: frame.label,
          image,
          ...(place ? { place } : {}),
        });
    } catch {
      popUps.failed("Couldn’t use this area. Try selecting it again.");
    } finally {
      close();
    }
  };

  return (
    <dialog
      ref={dialog}
      className="point-region"
      aria-label="Select an area"
      data-busy={busy ? "" : undefined}
      onCancel={(event) => {
        event.preventDefault();
        close();
      }}
      onKeyDown={(event) => event.stopPropagation()}
      onPointerDown={(event) => {
        if (busy || drag.current || event.button !== 0) return;
        if ((event.target as Element).closest(".point-hud")) return;
        event.preventDefault();
        event.currentTarget.setPointerCapture(event.pointerId);
        measure();
        const at = { x: event.clientX, y: event.clientY };
        drag.current = { pointer: event.pointerId, start: at, end: at };
      }}
      onPointerMove={(event) => {
        const held = drag.current;
        if (!held || held.pointer !== event.pointerId) return;
        held.end = { x: event.clientX, y: event.clientY };
        schedule();
      }}
      onPointerUp={(event) => void finish(event)}
      onLostPointerCapture={(event) => {
        if (drag.current?.pointer === event.pointerId) cancelDrag();
      }}
    >
      <div ref={picture} className="point-region__picture">
        {[0, 1, 2, 3].map((index) => (
          <div
            aria-hidden
            className="point-region__scrim"
            key={index}
            ref={(node) => {
              scrims.current[index] = node;
            }}
          />
        ))}
        <div aria-hidden className="point-region__box" hidden ref={box} />
        <div aria-hidden className="point-size" hidden ref={size} />
      </div>
      <div className="point-hud" data-edge="top" ref={hud} role="status">
        {busy ? (
          <>
            <span aria-hidden className="spinner" />
            <span>Preparing selection…</span>
          </>
        ) : (
          <>
            <span>Drag to select an area</span>
            <kbd>esc</kbd>
          </>
        )}
        <button
          aria-label="Cancel selection"
          className="point-hud__close"
          onClick={close}
          title="Cancel"
          type="button"
        >
          <Icon name="close" />
        </button>
      </div>
    </dialog>
  );
}
