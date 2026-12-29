import { generateKeyPairSync, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { createServer as createTcpServer, type Socket } from "node:net";
import { once } from "node:events";
import { describe, expect, it, vi } from "vitest";
import { WebSocketServer } from "ws";
import { BrowserSurfaceIdSchema } from "@opensteer/protocol";
import { BrowserChannelIdSchema } from "@opensteer/protocol/browser-relay";
import { gate } from "@opensteer/shared/test-support/observation";
import { withTimeout } from "@opensteer/shared/withTimeout";
import { closeHttpServerNow } from "@opensteer/shared/httpServer";
import { LocalBrowserRuntimeBridge } from "./browser-bridge.js";

async function fixture(capabilities: object = {}) {
  const server = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(
      JSON.stringify({
        wireVersion: 1,
        runtimeId: "runtime_test",
        state: "ready",
        sessionCount: 1,
        profileHostCount: 1,
        ...capabilities,
      }),
    );
  });
  const sockets = new WebSocketServer({ server });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("missing bridge port");
  const bridge = new LocalBrowserRuntimeBridge({
    bridgeToken: "a".repeat(64),
    runtimeId: "runtime_test",
    url: new URL(`http://127.0.0.1:${address.port}`),
  });
  const keys = generateKeyPairSync("ed25519");
  bridge.setAttachPublicKeys([
    {
      keyId: "test",
      publicKeyPem: keys.publicKey.export({ format: "pem", type: "spki" }).toString(),
    },
  ]);
  return {
    bridge,
    sockets,
    close: async () => {
      bridge.closeAll();
      for (const socket of sockets.clients) socket.terminate();
      await new Promise<void>((resolve) => sockets.close(() => resolve()));
      await closeHttpServerNow(server);
    },
  };
}

describe("LocalBrowserRuntimeBridge", () => {
  it("advertises only capabilities reported by the prepared runtime, with exact storage identity", async () => {
    const localProfileStorage = { storageInstanceId: randomUUID(), engine: "electron" };
    const f = await fixture({
      localProfileStorage,
      mobileViewport: 1,
      tabPreview: 1,
      standardCdpDefaults: 1,
    });
    const old = await fixture();
    try {
      expect(await f.bridge.capabilities()).toEqual({
        wireVersion: 1,
        localProfileStorage,
        mobileViewport: 1,
        tabPreview: 1,
        standardCdpDefaults: 1,
      });
      expect(await old.bridge.capabilities()).toEqual({ wireVersion: 1 });
    } finally {
      await f.close();
      await old.close();
    }
  });

  it("opens local relay channel 33", async () => {
    const f = await fixture();
    f.sockets.on("connection", (socket) =>
      socket.send(JSON.stringify({ type: "browser.attached" })),
    );
    try {
      for (let index = 0; index < 33; index++)
        await expect(
          f.bridge.attach(BrowserChannelIdSchema.parse(`bch_${randomUUID()}`), "abc.def.ghi", {
            onClosed() {},
            onServerMessage() {},
          }),
        ).resolves.toEqual({ type: "browser.attached" });
      expect(f.sockets.clients.size).toBe(33);
    } finally {
      await f.close();
    }
  });

  it("waits for page readiness rather than the transport upgrade", async () => {
    const f = await fixture();
    const held = gate({ label: "runtime initial page", deadlineMs: 2000 });
    const initialPage = {
      operationKey: "first-open",
      surfaceId: BrowserSurfaceIdSchema.parse(`bsf_${randomUUID()}`),
      navigation: "submitted",
    };
    f.sockets.once("connection", (socket) => {
      void held
        .enter()
        .then(() => socket.send(JSON.stringify({ type: "browser.attached", initialPage })))
        .catch(() => undefined);
    });
    let attached = false;
    const operation = f.bridge
      .attach(BrowserChannelIdSchema.parse(`bch_${randomUUID()}`), "abc.def.ghi", {
        onClosed() {},
        onServerMessage() {},
      })
      .then((result) => {
        attached = true;
        return result;
      });
    try {
      await held.entered;
      expect(attached).toBe(false);
      held.release();
      expect(
        await withTimeout(operation, 2000, {
          timeoutError: () => new Error("bridge never reported readiness"),
        }),
      ).toEqual({ type: "browser.attached", initialPage });
    } finally {
      held.release();
      await operation.catch(() => undefined);
      await f.close();
    }
  });
  it("relays the runtime's own refusal before attachment and keeps transport failures generic", async () => {
    const f = await fixture();
    const error = {
      code: "conflict",
      message: "Browser Session open-1 could not initialize (profile-state).",
      reason: "session-start.profile-state",
      retryable: false,
    } as const;
    f.sockets.once("connection", (socket) => {
      socket.send(JSON.stringify({ type: "browser.error", error }));
      f.sockets.once("connection", (next) => next.close(1011, "runtime stopped"));
    });
    const sink = { onClosed() {}, onServerMessage() {} };
    try {
      await expect(
        f.bridge.attach(BrowserChannelIdSchema.parse(`bch_${randomUUID()}`), "abc.def.ghi", sink),
      ).rejects.toMatchObject({ message: error.message, runtimeError: error });
      await expect(
        f.bridge.attach(BrowserChannelIdSchema.parse(`bch_${randomUUID()}`), "abc.def.ghi", sink),
      ).rejects.toMatchObject({
        message: "The local browser runtime rejected the relay.",
        retryable: true,
        runtimeError: undefined,
      });
    } finally {
      await f.close();
    }
  });
  it("ends a media pipe that never opened as a failed open, never as an error nobody handles", async () => {
    // A busy computer: the runtime's port accepts, and nothing answers the upgrade in time.
    const silent = createTcpServer();
    const accepted: Socket[] = [];
    silent.on("connection", (socket) => accepted.push(socket.on("error", () => undefined)));
    silent.listen(0, "127.0.0.1");
    await once(silent, "listening");
    const address = silent.address();
    if (!address || typeof address === "string") throw new Error("missing silent port");
    const unhandled = vi.fn();
    process.on("uncaughtExceptionMonitor", unhandled);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const opening = new LocalBrowserRuntimeBridge({
        bridgeToken: "a".repeat(64),
        runtimeId: "runtime_test",
        url: new URL(`http://127.0.0.1:${address.port}`),
      }).openMediaPipe({ onRecord: () => undefined });
      const refused = expect(opening).rejects.toThrow("Browser runtime connection timed out.");
      await vi.advanceTimersByTimeAsync(5_000);
      await refused;
      // The socket says on a later tick that it was closed before it opened.
      await new Promise((resolve) => setImmediate(resolve));
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
      process.off("uncaughtExceptionMonitor", unhandled);
      for (const socket of accepted) socket.destroy();
      await new Promise<void>((resolve) => silent.close(() => resolve()));
    }
  });
  it("reads the runtime's health projection without mistaking additive facts for failure", async () => {
    const f = await fixture();
    try {
      expect(await f.bridge.health()).toMatchObject({
        runtimeId: "runtime_test",
        sessionId: null,
        state: "ready",
        detail: null,
      });
    } finally {
      await f.close();
    }
  });

  it("M5/S8: enforces raw ingress text bounds before JSON parsing and refuses binary frames", async () => {
    const f = await fixture();
    const address = f.sockets.options.server!.address();
    if (!address || typeof address === "string") throw new Error("missing port");
    const bounded = new LocalBrowserRuntimeBridge({
      bridgeToken: "a".repeat(64),
      runtimeId: "runtime_test",
      url: new URL(`http://127.0.0.1:${address.port}`),
      maxTextFrameBytes: 128,
    });
    const keys = generateKeyPairSync("ed25519");
    bounded.setAttachPublicKeys([
      {
        keyId: "test",
        publicKeyPem: keys.publicKey.export({ format: "pem", type: "spki" }).toString(),
      },
    ]);
    try {
      const receivedText: unknown[] = [];
      const textDelivered = Promise.withResolvers<unknown>();
      const closed = Promise.withResolvers<number>();
      let serverSocket: import("ws").WebSocket | undefined;
      f.sockets.once("connection", (socket) => {
        serverSocket = socket;
        socket.send(JSON.stringify({ type: "browser.attached" }));
      });
      const ch = BrowserChannelIdSchema.parse(`bch_${randomUUID()}`);
      await bounded.attach(ch, "abc.def.ghi", {
        onClosed: (_id, code) => closed.resolve(code),
        onServerMessage: (_id, msg) => {
          receivedText.push(msg);
          textDelivered.resolve(msg);
        },
      });
      // Boundary text frame (<= 128 bytes) is actually sent, accepted, and delivered.
      const okPayload = JSON.stringify({
        type: "cdp.event",
        event: { method: "Page.loadEventFired", parameters: {}, sequence: 1 },
      });
      expect(Buffer.byteLength(okPayload, "utf8")).toBeLessThanOrEqual(128);
      serverSocket!.send(okPayload);
      expect(await textDelivered.promise).toMatchObject({
        type: "cdp.event",
        event: { method: "Page.loadEventFired", parameters: {}, sequence: 1 },
      });
      expect(receivedText).toHaveLength(1);
      // Oversized text frame (> 128 bytes) must be rejected BEFORE JSON.parse is called.
      const parseSpy = vi.spyOn(JSON, "parse");
      try {
        serverSocket!.send("not-json-" + "x".repeat(140));
        expect(await closed.promise).toBe(1007);
        expect(parseSpy).not.toHaveBeenCalled();
      } finally {
        parseSpy.mockRestore();
      }

      // Pictures travel over the media link: any binary frame on a browser channel closes it.
      const closedBinary = Promise.withResolvers<number>();
      let binSocket: import("ws").WebSocket | undefined;
      f.sockets.once("connection", (socket) => {
        binSocket = socket;
        socket.send(JSON.stringify({ type: "browser.attached" }));
      });
      const ch2 = BrowserChannelIdSchema.parse(`bch_${randomUUID()}`);
      await bounded.attach(ch2, "abc.def.ghi", {
        onClosed: (_id, code) => closedBinary.resolve(code),
        onServerMessage: (_id, msg) => receivedText.push(msg),
      });
      binSocket!.send(Buffer.from([0xff, 0xd8, 0xff, 0xd9]), { binary: true });
      expect(await closedBinary.promise).toBe(1007);
      expect(receivedText).toHaveLength(1);
    } finally {
      bounded.closeAll();
      await f.close();
    }
  });
});
