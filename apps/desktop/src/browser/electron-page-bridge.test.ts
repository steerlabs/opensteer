import { EventEmitter } from "node:events";
import type { IpcMain, WebContents, WebFrameMain } from "electron";
import { describe, expect, it, vi } from "vitest";
import { ElectronPageBridge } from "./electron-page-bridge.js";

function fakeFrame(options: {
  readonly frameTreeNodeId: number;
  readonly origin: string;
  readonly url?: string;
  readonly parent?: WebFrameMain | null;
  readonly onRpc?: (
    method: string,
    args: readonly unknown[],
    reply: (value: unknown) => void,
  ) => unknown | Promise<unknown>;
  readonly manualReply?: boolean;
}) {
  let destroyed = false;
  let currentUrl = options.url ?? `${options.origin}/`;
  let rpcReply: ((requestId: number, value: unknown) => void) | null = null;
  const frame: Partial<WebFrameMain> & {
    framesInSubtree: WebFrameMain[];
    destroy(): void;
    setUrl(url: string): void;
  } = {
    frameTreeNodeId: options.frameTreeNodeId,
    origin: options.origin,
    get url() {
      return currentUrl;
    },
    setUrl(url: string) {
      currentUrl = url;
    },
    parent: options.parent ?? null,
    framesInSubtree: [],
    isDestroyed: () => destroyed,
    destroy: () => {
      destroyed = true;
    },
    send: vi.fn(
      (
        _channel: string,
        payload: { requestId: number; method: string; args?: readonly unknown[] },
      ) => {
        if (payload.requestId === 0) {
          options.onRpc?.(payload.method, payload.args ?? [], () => {});
          return;
        }
        if (options.manualReply) {
          options.onRpc?.(payload.method, payload.args ?? [], (val) => {
            rpcReply?.(payload.requestId, val);
          });
          return;
        }
        const value = options.onRpc?.(payload.method, payload.args ?? [], () => {});
        queueMicrotask(() => {
          rpcReply?.(payload.requestId, value);
        });
      },
    ),
  };
  return {
    frame: frame as WebFrameMain & {
      framesInSubtree: WebFrameMain[];
      destroy(): void;
      setUrl(url: string): void;
    },
    bindReply: (reply: (requestId: number, value: unknown) => void) => {
      rpcReply = reply;
    },
  };
}

describe("ElectronPageBridge.checkPreviewAllowed", () => {
  it("inspects cross-origin OOPIFs via preload IPC and fails closed on sensitive, unverified, navigated, or newly added frames", async () => {
    const ipc = new EventEmitter();
    const bridge = new ElectronPageBridge(ipc as unknown as IpcMain);
    const webContentsEmitter = new EventEmitter();

    let mainVerdict: boolean | "cross-origin" = true;
    let oopifVerdict: boolean | "cross-origin" = true;
    const cleanups: string[] = [];
    const main = fakeFrame({
      frameTreeNodeId: 1,
      origin: "https://app.example",
      onRpc: (method, args) => {
        if (method === "previewAllowed" && args[1] === "cleanup") {
          cleanups.push(`main:${String(args[0])}`);
          return true;
        }
        return method === "previewAllowed" ? mainVerdict : null;
      },
    });
    const oopif = fakeFrame({
      frameTreeNodeId: 10,
      origin: "https://youtube.example",
      parent: main.frame,
      onRpc: (method, args) => {
        if (method === "previewAllowed" && args[1] === "cleanup") {
          cleanups.push(`oopif:${String(args[0])}`);
          return true;
        }
        return method === "previewAllowed" ? oopifVerdict : null;
      },
    });
    const sameOriginBlank = fakeFrame({
      frameTreeNodeId: 11,
      origin: "https://app.example",
      parent: main.frame,
    });
    main.frame.framesInSubtree = [main.frame, oopif.frame, sameOriginBlank.frame];

    const webContents = Object.assign(webContentsEmitter, {
      id: 42,
      isDestroyed: () => false,
      mainFrame: main.frame,
    }) as unknown as WebContents;

    const reply = (requestId: number, value: unknown) => {
      ipc.emit("opensteer:rpc-result", { sender: webContents }, { requestId, ok: true, value });
    };
    main.bindReply(reply);
    oopif.bindReply(reply);

    bridge.register(webContents);
    ipc.emit(
      "opensteer:frame-ready",
      { sender: webContents, senderFrame: main.frame },
      { contextId: 100, isMainFrame: true },
    );

    // Fast path: clean main frame with no visible cross-origin iframes never touches child frames.
    const fast = await bridge.checkPreviewAllowed(webContents, "tok-fast", true, 4_000);
    expect(fast?.mainContextId).toBe(100);
    expect(fast?.frames.size).toBe(0);
    expect(oopif.frame.send).not.toHaveBeenCalled();
    expect(
      await bridge.checkPreviewAllowed(webContents, "tok-fast", false, 4_000, { previous: fast! }),
    ).not.toBeNull();

    // Main reports visible cross-origin iframe, but OOPIF preload hasn't checked in yet -> fail closed & cleanup main!
    mainVerdict = "cross-origin";
    expect(await bridge.checkPreviewAllowed(webContents, "tok-missing", true, 4_000)).toBeNull();
    expect(cleanups).toContain("main:tok-missing");

    // OOPIF checks in -> clean cross-origin OOPIF succeeds!
    ipc.emit(
      "opensteer:frame-ready",
      { sender: webContents, senderFrame: oopif.frame },
      { contextId: 200, isMainFrame: false },
    );
    const withChild = await bridge.checkPreviewAllowed(webContents, "tok-xo", true, 4_000);
    expect(withChild?.frames.size).toBe(1);
    expect(
      await bridge.checkPreviewAllowed(webContents, "tok-xo", false, 4_000, {
        previous: withChild!,
      }),
    ).not.toBeNull();

    // Child URL changing mid-capture fails closed on post-check.
    const beforeNav = await bridge.checkPreviewAllowed(webContents, "tok-nav", true, 4_000);
    expect(beforeNav?.frames.size).toBe(1);
    oopif.frame.setUrl("https://youtube.example/checkout");
    expect(
      await bridge.checkPreviewAllowed(webContents, "tok-nav", false, 4_000, {
        previous: beforeNav!,
      }),
    ).toBeNull();

    // Main frame contextId changing mid-capture fails closed and releases guard.
    const beforeReload = await bridge.checkPreviewAllowed(webContents, "tok-reload", true, 4_000);
    expect(beforeReload?.frames.size).toBe(1);
    ipc.emit(
      "opensteer:frame-ready",
      { sender: webContents, senderFrame: main.frame },
      { contextId: 101, isMainFrame: true },
    );
    expect(
      await bridge.checkPreviewAllowed(webContents, "tok-reload", false, 4_000, {
        previous: beforeReload!,
      }),
    ).toBeNull();

    // Sensitive cross-origin OOPIF -> fail closed!
    oopifVerdict = false;
    expect(await bridge.checkPreviewAllowed(webContents, "tok-secret", true, 4_000)).toBeNull();

    // New cross-origin frame appearing mid-capture -> post-check fails closed!
    oopifVerdict = true;
    const beforeNew = await bridge.checkPreviewAllowed(webContents, "tok-mid", true, 4_000);
    expect(beforeNew?.frames.size).toBe(1);
    const lateOopif = fakeFrame({
      frameTreeNodeId: 12,
      origin: "https://stripe.example",
      parent: main.frame,
    });
    main.frame.framesInSubtree = [main.frame, oopif.frame, sameOriginBlank.frame, lateOopif.frame];
    expect(
      await bridge.checkPreviewAllowed(webContents, "tok-mid", false, 4_000, {
        previous: beforeNew!,
      }),
    ).toBeNull();

    // Explicit releasePreviewGuard dispatches cleanup to main and child frames.
    main.frame.framesInSubtree = [main.frame, oopif.frame, sameOriginBlank.frame];
    const forRelease = await bridge.checkPreviewAllowed(webContents, "tok-rel", true, 4_000);
    expect(forRelease).not.toBeNull();
    bridge.releasePreviewGuard(webContents, "tok-rel", forRelease!);
    expect(cleanups).toContain("main:tok-rel");
    expect(cleanups).toContain("oopif:tok-rel");

    // waitPreviewPaint verifies the exact guarded main contextId and returns false if not painted.
    expect(await bridge.waitPreviewPaint(webContents, forRelease!)).toBe(false);
    const paintMain = fakeFrame({
      frameTreeNodeId: 1,
      origin: "https://app.example",
      onRpc: (method) => (method === "previewPaint" ? true : null),
    });
    paintMain.bindReply(reply);
    const paintContents = Object.assign(new EventEmitter(), {
      id: 43,
      isDestroyed: () => false,
      mainFrame: paintMain.frame,
    }) as unknown as WebContents;
    const paintReply = (requestId: number, value: unknown) => {
      ipc.emit("opensteer:rpc-result", { sender: paintContents }, { requestId, ok: true, value });
    };
    paintMain.bindReply(paintReply);
    bridge.register(paintContents);
    ipc.emit(
      "opensteer:frame-ready",
      { sender: paintContents, senderFrame: paintMain.frame },
      { contextId: 500, isMainFrame: true },
    );
    expect(
      await bridge.waitPreviewPaint(paintContents, { mainContextId: 500, frames: new Map() }),
    ).toBe(true);
    expect(
      await bridge.waitPreviewPaint(paintContents, { mainContextId: 501, frames: new Map() }),
    ).toBe(false);

    bridge.close();
  });

  it("enforces shared deadline and AbortSignal across bounded-concurrency child frame RPCs", async () => {
    const ipc = new EventEmitter();
    const bridge = new ElectronPageBridge(ipc as unknown as IpcMain);
    const webContentsEmitter = new EventEmitter();

    const main = fakeFrame({
      frameTreeNodeId: 1,
      origin: "https://app.example",
      onRpc: (method) => (method === "previewAllowed" ? "cross-origin" : null),
    });
    const pendingReplies: Array<() => void> = [];
    const children = Array.from({ length: 8 }, (_, index) =>
      fakeFrame({
        frameTreeNodeId: 20 + index,
        origin: `https://embed-${index}.example`,
        parent: main.frame,
        manualReply: true,
        onRpc: (_method, _args, finish) => {
          pendingReplies.push(() => finish(true));
        },
      }),
    );
    main.frame.framesInSubtree = [main.frame, ...children.map((c) => c.frame)];
    const webContents = Object.assign(webContentsEmitter, {
      id: 99,
      isDestroyed: () => false,
      mainFrame: main.frame,
    }) as unknown as WebContents;
    const reply = (requestId: number, value: unknown) => {
      ipc.emit("opensteer:rpc-result", { sender: webContents }, { requestId, ok: true, value });
    };
    main.bindReply(reply);
    for (const child of children) child.bindReply(reply);

    bridge.register(webContents);
    ipc.emit(
      "opensteer:frame-ready",
      { sender: webContents, senderFrame: main.frame },
      { contextId: 100, isMainFrame: true },
    );
    children.forEach((child, index) => {
      ipc.emit(
        "opensteer:frame-ready",
        { sender: webContents, senderFrame: child.frame },
        { contextId: 300 + index, isMainFrame: false },
      );
    });

    // Bounded concurrency starts 6 of 8 frames concurrently and aborts immediately on AbortSignal.
    const abort = new AbortController();
    const pending = bridge.checkPreviewAllowed(webContents, "tok-abort", true, 4_000, {
      signal: abort.signal,
      deadlineMs: Date.now() + 4_000,
    });
    await vi.waitFor(() => expect(pendingReplies.length).toBe(6));
    abort.abort();
    expect(await pending).toBeNull();

    // Already-expired shared deadline fails immediately without sending child RPCs.
    pendingReplies.length = 0;
    expect(
      await bridge.checkPreviewAllowed(webContents, "tok-expired", true, 4_000, {
        deadlineMs: Date.now() - 1,
      }),
    ).toBeNull();
    expect(pendingReplies.length).toBe(0);

    bridge.close();
  });
});
