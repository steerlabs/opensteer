// @vitest-environment happy-dom
import { BrowserSurfaceIdSchema } from "@opensteer/core";
import { MediaCodec, type MediaConfigBody } from "@opensteer/media";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { MediaStreamCanvas } from "./media-stream-canvas.js";
import type { ViewerSurfaceSnapshot, WebMediaViewerClient } from "./media-viewer-client.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  document.body.replaceChildren();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const surfaceId = BrowserSurfaceIdSchema.parse("page-1");
const config: MediaConfigBody = {
  codec: MediaCodec.H264_ANNEX_B,
  epoch: 1,
  viewportWidth: 400,
  viewportHeight: 200,
  captureWidth: 800,
  captureHeight: 400,
  captureRevision: 7,
  deviceScaleFactor: 2,
  geometryRevision: 5,
};

function mount() {
  const stage = document.createElement("div");
  document.body.append(stage);
  vi.spyOn(stage, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 900.5, 300));
  vi.stubGlobal("devicePixelRatio", 2);
  root = createRoot(stage);
  const resize = vi.fn();
  const detach = vi.fn();
  const onState = vi.fn();
  const attachCanvas = vi.fn<WebMediaViewerClient["attachCanvas"]>(() => ({
    resize,
    detach,
    setVisible: vi.fn(),
  }));
  const mediaViewer = { attachCanvas };
  const render = (zoomScale = 1, allowUpscale = false) =>
    act(() =>
      root!.render(
        <MediaStreamCanvas
          allowUpscale={allowUpscale}
          mediaViewer={mediaViewer}
          mode="control"
          onState={onState}
          target={{ kind: "browser", sessionId: "browser-a", surfaceId }}
          zoomScale={zoomScale}
        />,
      ),
    );
  const draw = (picture: MediaConfigBody = config) => {
    const snapshot: ViewerSurfaceSnapshot = {
      key: "media",
      phase: "live",
      stale: false,
      picture: "frame",
      config: picture,
      displayedEpoch: picture.epoch,
      displayedGeometryRevision: picture.geometryRevision,
    };
    act(() => attachCanvas.mock.lastCall![1].onState(snapshot));
  };
  return { attachCanvas, detach, draw, onState, render, resize, stage };
}

it("sizes the canvas and stream from the painted geometry while keeping the capture revision", () => {
  const { attachCanvas, draw, onState, render, resize, stage } = mount();
  render();
  expect(attachCanvas.mock.lastCall![1].viewLongSide).toBe(1801);

  draw();
  expect(onState).toHaveBeenLastCalledWith(expect.anything(), {
    header: expect.objectContaining({ capture: { width: 400, height: 200, revision: 7 } }),
  });
  expect(stage.dataset.croppedRight).toBe("false");
  expect(stage.dataset.croppedBottom).toBe("false");
  expect(stage.style.getPropertyValue("--browser-frame-width")).toBe("600px");
  expect(stage.style.getPropertyValue("--browser-frame-height")).toBe("300px");
  expect(stage.style.getPropertyValue("--browser-frame-left")).toBe("150.25px");
  expect(resize.mock.calls).toEqual([[1200]]);
  draw();
  expect(resize.mock.calls).toEqual([[1200]]);

  const crop = { ...config, viewportHeight: 300, crop: { x: 0, y: 0, width: 400, height: 200 } };
  draw(crop);
  expect(stage.dataset.croppedBottom).toBe("true");
  expect(stage.style.getPropertyValue("--browser-frame-width")).toBe("400px");
  expect(stage.style.getPropertyValue("--browser-frame-height")).toBe("200px");
  expect(resize.mock.calls).toEqual([[1200], [800]]);

  render(1, true);
  draw(crop);
  expect(stage.style.getPropertyValue("--browser-frame-width")).toBe("600px");
  expect(resize).toHaveBeenLastCalledWith(1200);
});

it("debounces zoomed resolution requests, clamps them, and keeps the canvas attached", () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const { attachCanvas, detach, draw, render, resize } = mount();
  render();
  draw();
  const advance = (ms: number) => {
    act(() => {
      vi.advanceTimersByTime(ms);
    });
  };

  render(2);
  advance(100);
  render(2.5);
  advance(149);
  draw();
  expect(resize.mock.calls).toEqual([[1200]]);
  advance(1);
  expect(resize.mock.calls).toEqual([[1200], [3000]]);

  render(4);
  advance(150);
  expect(resize).toHaveBeenLastCalledWith(4096);
  render(0.5);
  advance(150);
  expect(resize).toHaveBeenLastCalledWith(1200);

  draw({ ...config, crop: { x: 0, y: 0, width: 100, height: 50 } });
  expect(resize).toHaveBeenLastCalledWith(256);
  expect(attachCanvas).toHaveBeenCalledOnce();
  expect(detach).not.toHaveBeenCalled();
});
