import { afterEach, describe, expect, it, vi } from "vitest";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});

describe("encoder page", () => {
  it("caps capture at the budget's frame rate, and moves the cap with each change the worker reports", async () => {
    const origin = "opensteer-internal://media-encoder";
    const events: unknown[] = [];
    let onMessage: ((event: unknown) => void) | undefined;
    const page = {
      opensteerMediaEncoder: {
        onCommand: () => undefined,
        sendEvent: (event: unknown) => events.push(event),
      },
      location: { href: `${origin}/index.html`, origin },
      addEventListener: (type: string, listener: (event: unknown) => void) => {
        if (type === "message") onMessage = listener;
      },
    };
    const track = {
      applyConstraints: vi.fn(async (_constraints: unknown) => undefined),
      addEventListener: () => undefined,
      stop: () => undefined,
    };
    const getDisplayMedia = vi.fn(async (_options: unknown) => ({
      getVideoTracks: () => [track],
      getTracks: () => [track],
    }));
    const workers: Array<{ onmessage: ((event: { data: unknown }) => void) | null }> = [];
    vi.stubGlobal("window", page);
    vi.stubGlobal("navigator", { mediaDevices: { getDisplayMedia } });
    vi.stubGlobal(
      "MediaStreamTrackProcessor",
      class {
        readonly readable = {};
      },
    );
    vi.stubGlobal(
      "Worker",
      class {
        onmessage: ((event: { data: unknown }) => void) | null = null;
        onerror = null;
        postMessage() {}
        terminate() {}
        constructor() {
          workers.push(this);
        }
      },
    );
    await import("./encoder-page.js");

    onMessage!({
      source: page,
      origin,
      data: {
        type: "opensteer-media-encoder:start",
        payload: {
          attemptId: 1,
          stream: 4,
          epoch: 1,
          maxLongSide: 1920,
          maxBitrateBps: 2_000_000,
          maxFps: 30,
          config: {},
        },
      },
      ports: [{ close: () => undefined }],
    });
    await vi.waitFor(() =>
      expect(events).toContainEqual({ type: "started", attemptId: 1, stream: 4 }),
    );
    expect(getDisplayMedia).toHaveBeenCalledWith({
      audio: false,
      video: { frameRate: { max: 30 }, resizeMode: "none" },
    });

    workers[0]!.onmessage!({ data: { type: "capture-rate", stream: 4, maxFps: 60 } });
    expect(track.applyConstraints).toHaveBeenLastCalledWith({
      frameRate: { max: 60 },
      resizeMode: "none",
    });
    workers[0]!.onmessage!({ data: { type: "capture-rate", stream: 4, maxFps: 15 } });
    expect(track.applyConstraints).toHaveBeenLastCalledWith({
      frameRate: { max: 15 },
      resizeMode: "none",
    });
  });
});
