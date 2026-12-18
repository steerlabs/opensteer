// @vitest-environment happy-dom
import { BrowserSurfaceIdSchema } from "@opensteer/core";
import { MediaCodec, type MediaConfigBody } from "@opensteer/media";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import * as workspace from "../components/workspace/workspace-context.js";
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
  const render = (
    zoomScale = 1,
    allowUpscale = false,
    props: Partial<Parameters<typeof MediaStreamCanvas>[0]> = {},
  ) =>
    act(() =>
      root!.render(
        <MediaStreamCanvas
          allowUpscale={allowUpscale}
          mediaViewer={mediaViewer}
          mode="control"
          onState={onState}
          target={{ kind: "browser", sessionId: "browser-a", surfaceId }}
          zoomScale={zoomScale}
          {...props}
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

it("starts a selected nonempty stage immediately, then follows intersection without reattaching for cosmetic changes", () => {
  let intersect!: (isIntersecting: boolean) => void;
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      constructor(cb: (entries: { isIntersecting: boolean }[]) => void) {
        intersect = (isIntersecting) => cb([{ isIntersecting }]);
      }
      observe() {}
      disconnect() {}
    },
  );
  const { render, attachCanvas, stage, detach, draw } = mount();
  render(1, false, { foreground: true, ariaLabel: "Page", role: "img" });
  expect(attachCanvas.mock.calls[0]![1].visible).toBe(true);
  const canvas = stage.querySelector("canvas");
  draw({ ...config, crop: { x: 0, y: 0, width: 200, height: 100 } });
  expect(stage.style.getPropertyValue("--browser-frame-width")).toBe("200px");
  render(1, true, { foreground: true, ariaLabel: "Renamed", role: "presentation" });
  expect(stage.querySelector("canvas")).toBe(canvas);
  expect(canvas?.getAttribute("aria-label")).toBe("Renamed");
  expect(canvas?.getAttribute("role")).toBe("presentation");
  expect(stage.style.getPropertyValue("--browser-frame-width")).toBe("600px");
  expect(attachCanvas).toHaveBeenCalledOnce();
  expect(detach).not.toHaveBeenCalled();
  const attachment = attachCanvas.mock.results[0]!.value;
  intersect(false);
  intersect(true);
  expect(vi.mocked(attachment.setVisible).mock.calls).toEqual([[false], [true]]);
});

it("waits for bounds and never starts a hidden or unobserved watch surface eagerly", () => {
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  const { render, attachCanvas, stage } = mount();
  vi.mocked(stage.getBoundingClientRect).mockReturnValue(new DOMRect(0, 0, 0, 0));
  render(1, false, { foreground: true });
  expect(attachCanvas.mock.calls[0]![1].visible).toBe(false);
  vi.mocked(stage.getBoundingClientRect).mockReturnValue(new DOMRect(0, 0, 500, 300));
  document.dispatchEvent(new Event("visibilitychange"));
  expect(attachCanvas.mock.results[0]!.value.setVisible).toHaveBeenCalledWith(true);
  render(1, false, { foreground: false });
  expect(attachCanvas.mock.results[0]!.value.setVisible).toHaveBeenLastCalledWith(false);
  render(1, false, { mode: "watch" });
  expect(attachCanvas.mock.lastCall![1].visible).toBe(false);
});

it("uses the same rect for a poster and live frame, without granting poster input or rewriting CSS", () => {
  const { render, attachCanvas, stage, onState, draw } = mount();
  render();
  const poster = {
    key: "poster",
    phase: "connecting",
    stale: true,
    picture: "poster",
    config: null,
    displayedEpoch: null,
    displayedGeometryRevision: null,
    posterSize: { width: 200, height: 100 },
  } as const;
  const options = attachCanvas.mock.lastCall![1];
  act(() => options.onState(poster));
  expect(onState).toHaveBeenLastCalledWith(poster, null);
  expect(stage.style.getPropertyValue("--browser-frame-width")).toBe("600px");
  act(() => options.onState({ ...poster, config }));
  const write = vi.spyOn(stage.style, "setProperty");
  draw();
  expect(write).not.toHaveBeenCalled();
  expect(stage.style.getPropertyValue("--browser-frame-left")).toBe("150.25px");
});

it("rejects late snapshots from a detached target before reporting a replacement", () => {
  const { render, attachCanvas, stage, onState, draw } = mount();
  render();
  draw();
  const canvas = stage.querySelector("canvas");
  const previous = attachCanvas.mock.lastCall![1];
  render(1, false, { target: { kind: "browser", sessionId: "next", surfaceId } });
  expect(stage.querySelector("canvas")).not.toBe(canvas);
  expect(stage.style.getPropertyValue("--browser-frame-width")).toBe("");
  previous.onState(onState.mock.lastCall![0]);
  expect(onState).toHaveBeenCalledOnce();
});

it("reports the final demand as soon as both the seam and dock have settled", () => {
  const layout = new workspace.LayoutPhaseStore();
  vi.spyOn(workspace, "useOptionalWorkspace").mockReturnValue({
    layout,
  } as workspace.WorkspaceState);
  const { render, stage, resize, attachCanvas } = mount();
  render();
  layout.hold(true);
  layout.set("settling");
  vi.mocked(stage.getBoundingClientRect).mockReturnValue(new DOMRect(0, 0, 1000, 500));
  layout.hold(false);
  expect(resize).not.toHaveBeenCalled();
  layout.set("settled");
  expect(resize.mock.calls).toEqual([[2000]]);
  expect(attachCanvas).toHaveBeenCalledOnce();
});

it("computes followsStage resolution from the stage without double-resizing and does not cancel debounce from onState", () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const layout = new workspace.LayoutPhaseStore();
  vi.spyOn(workspace, "useOptionalWorkspace").mockReturnValue({
    layout,
  } as workspace.WorkspaceState);
  const setSurface = vi.fn();
  const stage = document.createElement("div");
  document.body.append(stage);
  vi.spyOn(stage, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 756, 825));
  vi.stubGlobal("devicePixelRatio", 2);
  root = createRoot(stage);
  const resize = vi.fn();
  const attachCanvas = vi.fn<WebMediaViewerClient["attachCanvas"]>(() => ({
    resize,
    setSurface,
    detach: vi.fn(),
    setVisible: vi.fn(),
  }));
  const mediaViewer = { attachCanvas };
  act(() =>
    root!.render(
      <MediaStreamCanvas
        followsStage
        mediaViewer={mediaViewer}
        mode="control"
        onState={vi.fn()}
        stagePresentation
        target={{ kind: "browser", sessionId: "browser-a", surfaceId }}
      />,
    ),
  );
  expect(attachCanvas.mock.calls[0]![1].viewLongSide).toBe(1650);
  expect(attachCanvas.mock.calls[0]![1].surface).toMatchObject({
    width: 756,
    height: 825,
    dpr: 2,
    allowUpscale: false,
  });

  // Even when a narrower/different-aspect frame paints, followsStage stays locked to the stage.
  act(() =>
    attachCanvas.mock.calls[0]![1].onState({
      key: "media",
      phase: "live",
      stale: false,
      picture: "frame",
      config,
      displayedEpoch: 1,
      displayedGeometryRevision: 5,
    }),
  );
  expect(resize).not.toHaveBeenCalled();

  // During divider drag, onState must NOT flush an intermediate resize.
  layout.hold(true);
  vi.spyOn(stage, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 848, 825));
  act(() =>
    attachCanvas.mock.calls[0]![1].onState({
      key: "media",
      phase: "live",
      stale: false,
      picture: "frame",
      config: { ...config, epoch: 2 },
      displayedEpoch: 2,
      displayedGeometryRevision: 6,
    }),
  );
  expect(resize).not.toHaveBeenCalled();

  // Settling commits the final stage long side (848*2 = 1696) in one step and updates surface.
  layout.hold(false);
  expect(resize.mock.calls).toEqual([[1696]]);
  expect(setSurface).toHaveBeenLastCalledWith(
    expect.objectContaining({ width: 848, height: 825, dpr: 2 }),
  );

  // Touch zoom multiplies settled stage surface DPR so zoomed streams stay sharp (capped at 4096 px).
  act(() =>
    root!.render(
      <MediaStreamCanvas
        followsStage
        mediaViewer={mediaViewer}
        mode="control"
        onState={vi.fn()}
        stagePresentation
        target={{ kind: "browser", sessionId: "browser-a", surfaceId }}
        zoomScale={2}
      />,
    ),
  );
  vi.advanceTimersByTime(150);
  expect(resize).toHaveBeenLastCalledWith(3392);
  expect(setSurface).toHaveBeenLastCalledWith(
    expect.objectContaining({ width: 848, height: 825, dpr: 4 }),
  );
});
