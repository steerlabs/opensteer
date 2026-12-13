import { useLayoutEffect, useRef, useState, type RefObject } from "react";
import {
  namedPlacePart,
  pointPixels,
  readPlacePart,
  shownPage,
  type PointPosition,
} from "@opensteer/client/composer-shelf";
import type { PlaceItem } from "@opensteer/client/host";
import type { PlaceContentPart } from "@opensteer/core";
import { useShell } from "../app-shell.js";
import { useToast } from "../toast.js";
import { WindowLayer } from "../window-layer.js";
import { usePoint } from "./point.js";
import type { Picked } from "./submit.js";

interface Frame {
  canvas: HTMLCanvasElement;
  place: Promise<PlaceContentPart | null>;
  label: string;
  open: (pick: Picked) => void;
}

/** Use only the picture presented by this stage. A transferred canvas is a
 * valid drawImage source, even though only its worker can get its context. */
export function freezeFrame(stage: HTMLElement | null) {
  const live = stage?.querySelector<HTMLCanvasElement>("canvas[data-point-frame]");
  if (!live || !live.width || !live.height || !live.getClientRects().length) return null;
  const frame = document.createElement("canvas");
  frame.width = live.width;
  frame.height = live.height;
  const context = frame.getContext("2d");
  if (!context) return null;
  context.drawImage(live, 0, 0);
  return frame;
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
  const toast = useToast();
  const [frame, setFrame] = useState<Frame | null>(null);
  if (!open) return null;
  const pick = () => {
    try {
      const canvas = freezeFrame(stage.current);
      if (!canvas) throw new Error();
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
      setFrame({ canvas, label, place: reference, open });
    } catch {
      toast.error("Wait for a live picture, then try again.");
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
        <svg
          className="icon"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.8"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden
        >
          <path d="M8 3H5a2 2 0 0 0-2 2v3m13-5h3a2 2 0 0 1 2 2v3M3 16v3a2 2 0 0 0 2 2h3m3-10 10 4-4 2-2 4z" />
        </svg>
      </button>
      {frame ? (
        <WindowLayer>
          <Region frame={frame} close={() => setFrame(null)} />
        </WindowLayer>
      ) : null}
    </>
  );
}

function Region({ frame, close }: { frame: Frame; close: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const picture = useRef<HTMLDivElement>(null);
  const outline = useRef<HTMLDivElement>(null);
  const drag = useRef<{ start: PointPosition; pointer: number } | null>(null);
  const [busy, setBusy] = useState(false);
  const toast = useToast();
  useLayoutEffect(() => {
    const node = dialog.current!;
    const host = picture.current!;
    host.prepend(frame.canvas);
    node.showModal();
    return () => {
      node.close();
      frame.canvas.remove();
    };
  }, [frame]);
  const update = (event: React.PointerEvent) => {
    const held = drag.current;
    if (!held || held.pointer !== event.pointerId) return null;
    const rect = frame.canvas.getBoundingClientRect();
    const end = { x: event.clientX, y: event.clientY };
    const corner = held.start;
    const box = pointPixels(corner, end, rect, frame.canvas);
    const mark = outline.current!;
    mark.hidden = !box;
    if (box) {
      const sx = 100 / frame.canvas.width,
        sy = 100 / frame.canvas.height;
      Object.assign(mark.style, {
        left: box.x * sx + "%",
        top: box.y * sy + "%",
        width: box.width * sx + "%",
        height: box.height * sy + "%",
      });
    }
    return box;
  };
  const finish = async (event: React.PointerEvent) => {
    if (event.pointerId !== drag.current?.pointer) return;
    const box = update(event);
    drag.current = null;
    if (!box || box.width < 4 || box.height < 4) {
      outline.current!.hidden = true;
      return;
    }
    setBusy(true);
    const crop = document.createElement("canvas");
    crop.width = box.width;
    crop.height = box.height;
    try {
      const ctx = crop.getContext("2d");
      if (!ctx) throw new Error();
      ctx.drawImage(frame.canvas, box.x, box.y, box.width, box.height, 0, 0, box.width, box.height);
      const image = await new Promise<Blob | null>((resolve) =>
        crop.toBlob(resolve, "image/jpeg", 0.92),
      );
      if (!image) throw new Error();
      const place = await frame.place;
      if (dialog.current?.open)
        frame.open({
          id: crypto.randomUUID(),
          label: frame.label,
          image,
          ...(place ? { place } : {}),
        });
    } catch {
      toast.error("Couldn’t use this area. Try selecting it again.");
    } finally {
      close();
    }
  };
  return (
    <dialog
      ref={dialog}
      className="point-region"
      aria-label="Select an area"
      onCancel={close}
      onKeyDown={(event) => event.stopPropagation()}
    >
      <div className="point-region__bar">
        <span>{busy ? "Preparing selection…" : "Drag to select an area"}</span>
        <button type="button" className="btn" onClick={close}>
          Cancel
        </button>
      </div>
      <div
        ref={picture}
        className="point-region__picture"
        onPointerDown={(event) => {
          if (busy || drag.current || event.button !== 0) return;
          event.preventDefault();
          event.currentTarget.setPointerCapture(event.pointerId);
          drag.current = {
            pointer: event.pointerId,
            start: { x: event.clientX, y: event.clientY },
          };
        }}
        onPointerMove={update}
        onPointerUp={(event) => void finish(event)}
        onLostPointerCapture={(event) => {
          if (drag.current?.pointer === event.pointerId) {
            drag.current = null;
            outline.current!.hidden = true;
          }
        }}
      >
        <div hidden ref={outline} className="point-region__outline" />
      </div>
    </dialog>
  );
}
