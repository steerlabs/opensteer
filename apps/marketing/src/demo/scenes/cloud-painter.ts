import { createRenderer, type CloudFrame } from "./cloud-art.js";

type Paint = (frame: CloudFrame) => void;

function localPainter(canvas: HTMLCanvasElement, ready: () => void): Paint {
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Canvas unavailable");
  const paint = createRenderer(ctx);
  return (frame) => {
    paint(frame);
    ready();
  };
}

// Keep input and spring timing on the page. The worker paints the same frame
// as the local renderer and never queues a backlog of old drag positions.
export function cloudPainter(
  canvas: HTMLCanvasElement,
  ready: () => void,
  fallback: () => void,
): Paint {
  if (
    !canvas.transferControlToOffscreen ||
    typeof Worker === "undefined" ||
    typeof OffscreenCanvas === "undefined"
  ) {
    return localPainter(canvas, ready);
  }
  let worker: Worker | undefined;
  try {
    worker = new Worker(new URL("./cloud-worker.ts", import.meta.url), { type: "module" });
    const surface = canvas.transferControlToOffscreen();
    worker.postMessage(surface, [surface]);
  } catch {
    worker?.terminate();
    return replaceCanvas(canvas, ready);
  }

  const painter = worker;
  let last: CloudFrame | undefined;
  let pending: CloudFrame | undefined;
  let local: Paint | undefined;
  const send = (frame: CloudFrame) => {
    pending = frame;
    painter.postMessage(frame);
  };
  painter.onmessage = () => {
    ready();
    if (last && last !== pending) send(last);
    else pending = undefined;
  };
  painter.onerror = (error) => {
    error.preventDefault();
    // The canvas transfer and the first frame can both report a worker error.
    if (local) return;
    painter.terminate();
    painter.onmessage = null;
    try {
      local = replaceCanvas(canvas, ready);
      if (last) local(last);
    } catch {
      // Recovery runs after mount, outside the synchronous setup error handler.
      local = () => {};
      fallback();
    }
  };
  return (frame) => {
    if (local) return local(frame);
    last = frame;
    if (!pending) send(frame);
  };
}

// A transferred canvas cannot be reclaimed by the main thread.
function replaceCanvas(canvas: HTMLCanvasElement, ready: () => void): Paint {
  const replacement = canvas.cloneNode(false) as HTMLCanvasElement;
  canvas.replaceWith(replacement);
  return localPainter(replacement, ready);
}
