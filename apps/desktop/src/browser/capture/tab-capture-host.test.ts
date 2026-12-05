import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const electronMock = vi.hoisted(() => {
  class SimpleEmitter {
    readonly #listeners = new Map<string, Set<(...args: unknown[]) => void>>();
    on(event: string, fn: (...args: unknown[]) => void) {
      let set = this.#listeners.get(event);
      if (!set) {
        set = new Set();
        this.#listeners.set(event, set);
      }
      set.add(fn);
      return this;
    }
    emit(event: string, ...args: unknown[]) {
      for (const fn of this.#listeners.get(event) ?? []) fn(...args);
      return true;
    }
  }

  const ipcListeners = new Map<string, Set<(...args: unknown[]) => void>>();
  const createdWins: FakeBrowserWindow[] = [];
  let displayMediaHandler:
    ((req: unknown, cb: (streams: { video?: unknown } | null) => void) => void) | null = null;

  class FakeMessagePort extends SimpleEmitter {
    closed = false;
    posted: unknown[] = [];
    postMessage(msg: unknown) {
      this.posted.push(msg);
    }
    start() {}
    close() {
      this.closed = true;
    }
  }

  class FakeMessageChannelMain {
    port1 = new FakeMessagePort();
    port2 = new FakeMessagePort();
  }

  class FakeBrowserWindow extends SimpleEmitter {
    destroyed = false;
    sent: Array<{ channel: string; payload: unknown }> = [];
    posted: Array<{ channel: string; payload: unknown; ports: unknown[] }> = [];
    webContents = Object.assign(new SimpleEmitter(), {
      send: (channel: string, payload: unknown) => {
        this.sent.push({ channel, payload });
      },
      postMessage: (channel: string, payload: unknown, ports: unknown[]) => {
        this.posted.push({ channel, payload, ports });
      },
    });
    constructor() {
      super();
      createdWins.push(this);
    }
    isDestroyed() {
      return this.destroyed;
    }
    async loadURL() {
      queueMicrotask(() => {
        emitIpc("opensteer-media-encoder:event", { sender: this.webContents }, { type: "ready" });
      });
    }
    destroy() {
      this.destroyed = true;
    }
  }

  function emitIpc(channel: string, event: unknown, payload: unknown) {
    for (const listener of ipcListeners.get(channel) ?? []) {
      listener(event, payload);
    }
  }

  return {
    ipcListeners,
    emitIpc,
    getLatestWin: () => createdWins.at(-1) ?? null,
    getDisplayMediaHandler: () => displayMediaHandler,
    reset() {
      ipcListeners.clear();
      createdWins.length = 0;
      displayMediaHandler = null;
    },
    module: {
      BrowserWindow: FakeBrowserWindow,
      MessageChannelMain: FakeMessageChannelMain,
      ipcMain: {
        on: (channel: string, fn: (...args: unknown[]) => void) => {
          let set = ipcListeners.get(channel);
          if (!set) {
            set = new Set();
            ipcListeners.set(channel, set);
          }
          set.add(fn);
        },
        removeListener: (channel: string, fn: (...args: unknown[]) => void) => {
          ipcListeners.get(channel)?.delete(fn);
        },
      },
      session: {
        fromPartition: () => ({
          protocol: { handle: vi.fn() },
          webRequest: { onBeforeRequest: vi.fn() },
          setPermissionCheckHandler: vi.fn(),
          setPermissionRequestHandler: vi.fn(),
          setDisplayMediaRequestHandler: (
            handler: (req: unknown, cb: (streams: { video?: unknown } | null) => void) => void,
          ) => {
            displayMediaHandler = handler;
          },
        }),
      },
    },
  };
});

vi.mock("electron", () => electronMock.module);

import { TabCaptureHost } from "./tab-capture-host.js";

describe("TabCaptureHost", () => {
  let distDir: string;

  beforeEach(() => {
    electronMock.reset();
    distDir = mkdtempSync(path.join(tmpdir(), "opensteer-capture-host-"));
    writeFileSync(path.join(distDir, "browser-media-encoder-page.js"), "// page");
    writeFileSync(path.join(distDir, "browser-media-encoder-worker.js"), "// worker");
  });

  afterEach(() => {
    rmSync(distDir, { recursive: true, force: true });
  });

  function makeWebContents(id: number) {
    return {
      id,
      destroyed: false,
      mainFrame: { id, isDestroyed: () => false },
      invalidate: vi.fn(),
      isDestroyed() {
        return this.destroyed;
      },
    };
  }

  it("serializes getDisplayMedia acquires, matches by attemptId, relays pictures, nudges and stills, and notifies on renderer crash", async () => {
    const attachedPorts: number[] = [];
    const host = new TabCaptureHost({
      distDir,
      preloadPath: path.join(distDir, "preload.cjs"),
      portSink: {
        attachMediaStreamPort: (stream) => {
          attachedPorts.push(stream);
          return true;
        },
      },
    });

    const wc1 = makeWebContents(1);
    const wc2 = makeWebContents(2);
    const ended1: string[] = [];
    const pictures1: boolean[] = [];
    const release1 = vi.fn();
    const release2 = vi.fn();

    const p1 = host.startCapture(wc1 as never, release1, {
      stream: 10,
      epoch: 1,
      maxLongSide: 2560,
      maxBitrateBps: 4_000_000,
      maxFps: 60,
      config: {
        viewportWidth: 1280,
        viewportHeight: 800,
        deviceScaleFactor: 2,
        geometryRevision: 1,
      },
      onEnded: (reason) => ended1.push(reason),
      onPicture: (owed) => pictures1.push(owed),
    });
    const p2 = host.startCapture(wc2 as never, release2, {
      stream: 20,
      epoch: 1,
      maxLongSide: 2560,
      maxBitrateBps: 4_000_000,
      maxFps: 60,
      config: {
        viewportWidth: 1024,
        viewportHeight: 768,
        deviceScaleFactor: 1,
        geometryRevision: 1,
      },
      onEnded: () => undefined,
      onPicture: () => undefined,
    });

    await vi.waitFor(() => {
      expect(electronMock.getLatestWin()?.posted.length).toBe(1);
    });
    const win = electronMock.getLatestWin()!;
    const firstPayload = win.posted[0]!.payload as { attemptId: number; stream: number };
    expect(firstPayload.stream).toBe(10);

    // Display media handler returns ONLY wc1.mainFrame while acquire #1 is active!
    const chosen: unknown[] = [];
    electronMock.getDisplayMediaHandler()!({}, (res) => chosen.push(res?.video));
    expect(chosen).toEqual([wc1.mainFrame]);

    // A mismatched attemptId must NOT settle acquire #1.
    electronMock.emitIpc(
      "opensteer-media-encoder:event",
      { sender: win.webContents },
      { type: "started", stream: 10, attemptId: firstPayload.attemptId + 999 },
    );
    await Promise.resolve();
    expect(win.posted.length).toBe(1);

    // Matching attemptId settles acquire #1 -> immediately unlocks acquire #2!
    electronMock.emitIpc(
      "opensteer-media-encoder:event",
      { sender: win.webContents },
      { type: "started", stream: 10, attemptId: firstPayload.attemptId },
    );
    const s1 = await p1;
    // Only the TabStream asks the page to paint.
    expect(wc1.invalidate).not.toHaveBeenCalled();
    s1.nudge();
    expect(wc1.invalidate).toHaveBeenCalledTimes(1);

    s1.updateConfig(1, {
      viewportWidth: 1440,
      viewportHeight: 900,
      deviceScaleFactor: 2,
      geometryRevision: 2,
    });
    const still = new Uint8Array([0xff, 0xd8, 0xff, 0xd9]);
    s1.pushStill(still);
    expect(win.sent.map(({ payload }) => payload)).toEqual([
      {
        type: "update-config",
        stream: 10,
        epoch: 1,
        config: {
          viewportWidth: 1440,
          viewportHeight: 900,
          deviceScaleFactor: 2,
          geometryRevision: 2,
        },
      },
      { type: "still", stream: 10, jpeg: still },
    ]);
    expect(wc1.invalidate).toHaveBeenCalledTimes(1);

    // The worker's picture reports reach the stream that started this attempt, and no other.
    for (const [attemptId, owed] of [
      [firstPayload.attemptId + 999, false],
      [firstPayload.attemptId, false],
      [firstPayload.attemptId, true],
    ] as const) {
      electronMock.emitIpc(
        "opensteer-media-encoder:event",
        { sender: win.webContents },
        { type: "picture", stream: 10, attemptId, owed },
      );
    }
    expect(pictures1).toEqual([false, true]);

    await vi.waitFor(() => {
      expect(win.posted.length).toBe(2);
    });
    const secondPayload = win.posted[1]!.payload as { attemptId: number; stream: number };
    expect(secondPayload.stream).toBe(20);
    electronMock.emitIpc(
      "opensteer-media-encoder:event",
      { sender: win.webContents },
      { type: "started", stream: 20, attemptId: secondPayload.attemptId },
    );
    const s2 = await p2;
    expect(attachedPorts).toEqual([10, 20]);

    // Encoder renderer crash notifies active streams and releases rendering demand cleanly.
    win.webContents.emit("render-process-gone");
    expect(ended1).toEqual(["encoder-renderer-crashed"]);
    expect(release1).toHaveBeenCalledTimes(1);
    expect(release2).toHaveBeenCalledTimes(1);

    await s1.close();
    await s2.close();
    host.close();
  });

  it("releases rendering demand when #ensureWindow() or port attachment fails before #live registration", async () => {
    const missingDir = path.join(distDir, "nonexistent-scripts");
    const hostMissingScripts = new TabCaptureHost({
      distDir: missingDir,
      preloadPath: path.join(distDir, "preload.cjs"),
      portSink: { attachMediaStreamPort: () => true },
    });
    const wc1 = makeWebContents(101);
    const releaseOnWindowError = vi.fn();

    await expect(
      hostMissingScripts.startCapture(wc1 as never, releaseOnWindowError, {
        stream: 30,
        epoch: 1,
        maxLongSide: 1920,
        maxBitrateBps: 4_000_000,
        maxFps: 60,
        config: {
          viewportWidth: 1280,
          viewportHeight: 800,
          deviceScaleFactor: 1,
          geometryRevision: 1,
        },
        onEnded: () => undefined,
        onPicture: () => undefined,
      }),
    ).rejects.toThrow();
    expect(releaseOnWindowError).toHaveBeenCalledTimes(1);
    hostMissingScripts.close();

    // Also verify releaseRender runs exactly once if portSink.attachMediaStreamPort throws.
    const hostThrowingSink = new TabCaptureHost({
      distDir,
      preloadPath: path.join(distDir, "preload.cjs"),
      portSink: {
        attachMediaStreamPort: () => {
          throw new Error("port-attach-boom");
        },
      },
    });
    const wc2 = makeWebContents(102);
    const releaseOnAttachError = vi.fn();

    await expect(
      hostThrowingSink.startCapture(wc2 as never, releaseOnAttachError, {
        stream: 31,
        epoch: 1,
        maxLongSide: 1920,
        maxBitrateBps: 4_000_000,
        maxFps: 60,
        config: {
          viewportWidth: 1280,
          viewportHeight: 800,
          deviceScaleFactor: 1,
          geometryRevision: 1,
        },
        onEnded: () => undefined,
        onPicture: () => undefined,
      }),
    ).rejects.toThrow("port-attach-boom");
    expect(releaseOnAttachError).toHaveBeenCalledTimes(1);
    hostThrowingSink.close();
  });
});
