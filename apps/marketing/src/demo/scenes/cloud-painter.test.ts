// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cloudPainter } from "./cloud-painter.js";

const { draw } = vi.hoisted(() => ({ draw: vi.fn() }));
vi.mock("./cloud-art.js", () => ({ createRenderer: () => draw }));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  draw.mockClear();
});

function start() {
  const worker = {
    postMessage: vi.fn(),
    terminate: vi.fn(),
    onmessage: () => {},
    onerror: (_event: ErrorEvent) => {},
  };
  vi.stubGlobal(
    "Worker",
    class {
      constructor() {
        return worker;
      }
    },
  );
  vi.stubGlobal("OffscreenCanvas", class {});
  const host = document.createElement("div");
  const canvas = document.createElement("canvas");
  host.append(canvas);
  const surface = new OffscreenCanvas(1, 1);
  canvas.transferControlToOffscreen = () => surface;
  const ready = vi.fn();
  const fallback = vi.fn();
  const paint = cloudPainter(canvas, ready, fallback);
  expect(worker.postMessage).toHaveBeenCalledWith(surface, [surface]);
  worker.postMessage.mockClear();
  return { host, canvas, paint, ready, worker, fallback };
}

const frame = (angle: number) => ({
  width: 960,
  height: 640,
  pose: { angle, tilt: 0.278, light: 0, power: 0, lower: 1, upper: 1 },
});

describe("Cloud Computer rendering", () => {
  it("keeps only the latest drag position while the worker paints", () => {
    const { worker, ready, paint } = start();
    paint(frame(0));
    paint(frame(1));
    paint(frame(2));
    expect(worker.postMessage.mock.calls).toEqual([[frame(0)]]);
    expect(ready).not.toHaveBeenCalled();
    worker.onmessage();
    expect(ready).toHaveBeenCalledOnce();
    worker.onmessage();
    expect(worker.postMessage.mock.calls).toEqual([[frame(0)], [frame(2)]]);
    paint(frame(3));
    expect(worker.postMessage).toHaveBeenLastCalledWith(frame(3));
  });

  it("repaints the latest pose locally and keeps accepting input after a worker error", () => {
    const { worker, host, canvas, paint } = start();
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(
      {} as CanvasRenderingContext2D,
    );
    paint(frame(0));
    paint(frame(1));
    worker.onerror(new ErrorEvent("error"));
    expect(worker.terminate).toHaveBeenCalledOnce();
    expect(host.querySelector("canvas")).not.toBe(canvas);
    paint(frame(2));
    expect(draw.mock.calls).toEqual([[frame(1)], [frame(2)]]);
    expect(worker.postMessage).toHaveBeenCalledOnce();
  });

  it("falls back once if both the worker and replacement canvas fail", () => {
    const { worker, paint, ready, fallback } = start();
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
    paint(frame(0));
    worker.onerror(new ErrorEvent("error"));
    worker.onerror(new ErrorEvent("error"));
    paint(frame(1));
    expect(fallback).toHaveBeenCalledOnce();
    expect(worker.terminate).toHaveBeenCalledOnce();
    expect(worker.postMessage).toHaveBeenCalledOnce();
    expect(ready).not.toHaveBeenCalled();
  });

  it("falls back if the local renderer fails while replaying the last frame", () => {
    const { worker, paint, fallback } = start();
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(
      {} as CanvasRenderingContext2D,
    );
    draw.mockImplementationOnce(() => {
      throw new Error("Canvas lost");
    });
    paint(frame(0));
    worker.onerror(new ErrorEvent("error"));
    expect(fallback).toHaveBeenCalledOnce();
  });
});
