import { afterEach, describe, expect, it, vi } from "vitest";

const electron = vi.hoisted(() => ({
  contextBridge: { exposeInMainWorld: vi.fn() },
  ipcRenderer: { on: vi.fn(), send: vi.fn() },
}));
vi.mock("electron", () => electron);

const channel = "opensteer-media-encoder:message";
const origin = "opensteer-internal://media-encoder";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.resetModules();
});

function makeMedia() {
  const track = {
    applyConstraints: vi.fn(async (_constraints: unknown) => undefined),
    addEventListener: vi.fn(),
    stop: vi.fn(),
  };
  return { track, getVideoTracks: () => [track], getTracks: () => [track] };
}

async function setupPage() {
  vi.useFakeTimers();
  const events: unknown[] = [];
  let onMessage: (event: unknown) => void;
  const page = {
    opensteerMediaEncoder: { sendEvent: (event: unknown) => events.push(event) },
    location: { href: `${origin}/index.html`, origin },
    addEventListener: (type: string, listener: (event: unknown) => void) => {
      if (type === "message") onMessage = listener;
    },
  };
  const getDisplayMedia = vi.fn(async (_options: unknown) => makeMedia());
  const workers: FakeWorker[] = [];
  class FakeWorker {
    onmessage: ((event: { data: unknown }) => void) | null = null;
    onerror: ((event: { message: string }) => void) | null = null;
    onmessageerror: (() => void) | null = null;
    readonly postMessage = vi.fn();
    readonly terminate = vi.fn();
    constructor() {
      workers.push(this);
    }
    emit(data: unknown) {
      this.onmessage?.({ data });
    }
  }
  vi.stubGlobal("window", page);
  vi.stubGlobal("navigator", { mediaDevices: { getDisplayMedia } });
  vi.stubGlobal(
    "MediaStreamTrackProcessor",
    class {
      readonly readable = {};
    },
  );
  vi.stubGlobal("Worker", FakeWorker);
  await import("./encoder-page.js");

  function message(
    payload: object,
    ports: unknown[] = [],
    source: object = page,
    senderOrigin = origin,
  ) {
    onMessage({ source, origin: senderOrigin, data: { type: channel, payload }, ports });
  }

  function start(captureId: number, source: object = page, senderOrigin = origin) {
    const port = { close: vi.fn() };
    message(
      {
        type: "start",
        captureId,
        stream: 4,
        epoch: 1,
        maxLongSide: 1920,
        maxBitrateBps: 2_000_000,
        maxFps: 30,
        config: {},
      },
      [port],
      source,
      senderOrigin,
    );
    return port;
  }
  return { events, message, start, getDisplayMedia, workers };
}

describe("encoder page", () => {
  it("waits for the worker before acknowledging start and reports constraint failures", async () => {
    const { events, start, getDisplayMedia, workers } = await setupPage();
    const media = makeMedia();
    getDisplayMedia.mockResolvedValueOnce(media);
    const port = start(11);
    await Promise.resolve();

    expect(getDisplayMedia).toHaveBeenCalledWith({
      audio: false,
      video: { frameRate: { max: 30 }, resizeMode: "none" },
    });
    expect(events).toEqual([{ type: "ready" }]);
    expect(workers[0]!.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ type: "start", captureId: 11, stream: 4, uplinkPort: port }),
      [expect.anything(), port],
    );
    workers[0]!.emit({ type: "started", captureId: 12 });
    expect(events).toHaveLength(1);
    workers[0]!.emit({ type: "started", captureId: 11 });
    expect(events).toContainEqual({ type: "started", captureId: 11, stream: 4 });

    workers[0]!.emit({ type: "capture-rate", captureId: 11, maxFps: 60 });
    expect(media.track.applyConstraints).toHaveBeenLastCalledWith({
      frameRate: { max: 60 },
      resizeMode: "none",
    });
    media.track.applyConstraints.mockRejectedValueOnce(new Error("Overconstrained"));
    workers[0]!.emit({ type: "capture-rate", captureId: 11, maxFps: 15 });
    expect(media.track.applyConstraints).toHaveBeenLastCalledWith({
      frameRate: { max: 15 },
      resizeMode: "none",
    });
    await Promise.resolve();
    expect(events).toContainEqual({
      type: "diagnostic",
      kind: "constraints-failed",
      captureId: 11,
      stream: 4,
      reason: "Overconstrained",
    });
  });

  it.each(["fatal", "error"] as const)(
    "reports a worker %s before started as a start failure",
    async (type) => {
      const { events, start, getDisplayMedia, workers } = await setupPage();
      const media = makeMedia();
      getDisplayMedia.mockResolvedValueOnce(media);
      start(22);
      await Promise.resolve();
      if (type === "fatal") {
        workers[0]!.emit({ type, captureId: 22, reason: "worker failed" });
      } else {
        workers[0]!.onerror?.({ message: "worker failed" });
      }
      workers[0]!.emit({ type: "started", captureId: 22 });

      expect(events).toEqual([
        { type: "ready" },
        { type: "start-failed", captureId: 22, stream: 4, reason: "worker failed" },
      ]);
      expect(media.track.stop).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(500);
      expect(workers[0]!.terminate).toHaveBeenCalledTimes(1);
    },
  );

  it("lets equal stream handles coexist and routes control commands by capture ID", async () => {
    const { events, message, start, getDisplayMedia, workers } = await setupPage();
    const first = makeMedia();
    const other = makeMedia();
    getDisplayMedia.mockResolvedValueOnce(first).mockResolvedValueOnce(other);
    start(31);
    start(32);
    await Promise.resolve();
    workers[0]!.emit({ type: "started", captureId: 31 });
    workers[1]!.emit({ type: "started", captureId: 32 });

    const config = { viewportWidth: 600 };
    const jpeg = new Uint8Array([42]);
    message({ type: "update-config", captureId: 32, epoch: 1, config });
    message({ type: "still", captureId: 31, jpeg });
    message({ type: "stop", captureId: 31 });
    workers[0]!.emit({ type: "picture", captureId: 31, owed: true });
    workers[1]!.emit({ type: "picture", captureId: 32, owed: false });

    expect(first.track.stop).toHaveBeenCalledOnce();
    expect(other.track.stop).not.toHaveBeenCalled();
    expect(workers[0]!.postMessage.mock.calls.slice(1)).toEqual([
      [{ type: "still", captureId: 31, jpeg }],
      [{ type: "stop", captureId: 31 }],
    ]);
    expect(workers[1]!.postMessage.mock.calls.slice(1)).toEqual([
      [{ type: "update-config", captureId: 32, epoch: 1, config }],
    ]);
    expect(events).toEqual([
      { type: "ready" },
      { type: "started", captureId: 31, stream: 4 },
      { type: "started", captureId: 32, stream: 4 },
      { type: "picture", captureId: 32, stream: 4, owed: false },
    ]);
  });

  it("acknowledges a stop during getDisplayMedia only after the request settles", async () => {
    const { events, message, start, getDisplayMedia, workers } = await setupPage();
    const pending = Promise.withResolvers<ReturnType<typeof makeMedia>>();
    const media = makeMedia();
    getDisplayMedia.mockReturnValueOnce(pending.promise);
    const port = start(41);
    message({ type: "stop", captureId: 41 });
    expect(port.close).toHaveBeenCalledOnce();
    expect(events).toEqual([{ type: "ready" }]);

    pending.resolve(media);
    await Promise.resolve();
    expect(media.track.stop).toHaveBeenCalledOnce();
    expect(workers).toHaveLength(0);
    expect(events).toContainEqual({
      type: "start-failed",
      captureId: 41,
      stream: 4,
      reason: "capture-cancelled-during-acquire",
    });
  });

  it("ignores commands from another source or origin", async () => {
    const { start, getDisplayMedia } = await setupPage();
    start(51, {});
    start(52, undefined, "https://example.com");
    expect(getDisplayMedia).not.toHaveBeenCalled();
  });
});

it("forwards start and stop in order through the preload with only sendEvent exposed", async () => {
  const postMessage = vi.fn();
  vi.stubGlobal("window", { location: { origin }, postMessage });
  await import("./encoder-preload.js");

  expect(electron.ipcRenderer.on).toHaveBeenCalledTimes(1);
  expect(electron.ipcRenderer.on.mock.calls[0]![0]).toBe(channel);
  const deliver = electron.ipcRenderer.on.mock.calls[0]![1] as (
    event: object,
    payload: object,
  ) => void;
  const port = { close: vi.fn() };
  const start = { type: "start", captureId: 1, stream: 4 };
  const stop = { type: "stop", captureId: 1 };
  deliver({ ports: [port] }, start);
  deliver({ ports: [] }, stop);
  expect(postMessage.mock.calls).toEqual([
    [{ type: channel, payload: start }, origin, [port]],
    [{ type: channel, payload: stop }, origin, []],
  ]);
  const [name, bridge] = electron.contextBridge.exposeInMainWorld.mock.calls[0] as [
    string,
    { sendEvent(event: unknown): void },
  ];
  expect(name).toBe("opensteerMediaEncoder");
  expect(Object.keys(bridge)).toEqual(["sendEvent"]);
  expect(Object.isFrozen(bridge)).toBe(true);
  bridge.sendEvent({ type: "ready" });
  expect(electron.ipcRenderer.send).toHaveBeenCalledWith("opensteer-media-encoder:event", {
    type: "ready",
  });
});
