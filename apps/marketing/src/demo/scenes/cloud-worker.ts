import { createRenderer, type CloudFrame } from "./cloud-art.js";

let paint: ReturnType<typeof createRenderer>;

self.onmessage = ({ data }: MessageEvent<OffscreenCanvas | CloudFrame>) => {
  if (data instanceof OffscreenCanvas) {
    const ctx = data.getContext("2d");
    if (!ctx) throw new Error("Offscreen rendering unavailable");
    paint = createRenderer(ctx);
    return;
  }
  paint(data);
  self.postMessage(null);
};
