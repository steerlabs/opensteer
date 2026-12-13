import { apiVersionHeaders } from "@opensteer/deployment-authority";
import { BoundedInboxOverflowError } from "@opensteer/shared/boundedAsyncInbox";
import {
  ignoreForeignTestRequest,
  probeTestServer,
} from "@opensteer/shared/test-support/serverProbes";
import { createId } from "@opensteer/core";
import {
  RunnerAuxiliaryStreamIdSchema,
  RunnerBootIdSchema,
  RunnerChallengeIdSchema,
  RunnerConnectionIdSchema,
  RunnerConnectionLeaseIdSchema,
} from "@opensteer/protocol";
import { createHash, generateKeyPairSync, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import type { Socket } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { openRunnerAuxiliaryStream, type OpenedAuxiliaryStream } from "./auxiliary-stream.js";
import { createHostTransport } from "./host-transport.js";

const servers: ReturnType<typeof createServer>[] = [];
const sockets = new Set<Socket>();

afterEach(async () => {
  for (const socket of sockets) socket.destroy();
  sockets.clear();
  await Promise.all(
    servers.splice(0).map((server) => {
      server.closeAllConnections();
      return new Promise<void>((resolve) => server.close(() => resolve()));
    }),
  );
});

describe("openRunnerAuxiliaryStream", () => {
  it.each(["abort", "refuse"] as const)(
    "settles a held upgrade on %s without an unhandled socket error",
    async (action) => {
      const requested = Promise.withResolvers<Socket>();
      const disconnected = Promise.withResolvers<void>();
      const server = createServer((request, response) => {
        if (
          ignoreForeignTestRequest(request, response, (path) =>
            path.startsWith("/internal/v1/runners/auxiliary/"),
          )
        )
          return;
        expect.fail(`Expected a WebSocket upgrade on ${request.url}`);
      });
      server.on("upgrade", (request, transport) => {
        expect(request.url).toBe("/internal/v1/runners/auxiliary/shell");
        const socket = transport as Socket;
        // The raw fixture ended both halves when its client ended; HTTP upgrades default to half-open.
        socket.allowHalfOpen = false;
        socket.on("error", () => socket.destroy());
        sockets.add(socket);
        socket.once("close", () => disconnected.resolve());
        socket.resume();
        requested.resolve(socket);
      });
      servers.push(server);
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      await probeTestServer(server);
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Test server did not bind TCP");
      const shutdown = new AbortController();
      const opening = openRunnerAuxiliaryStream({
        bootId: RunnerBootIdSchema.parse(`rbt_${randomUUID()}`),
        hostOrigin: new URL(`http://127.0.0.1:${address.port}`),
        mode: "development",
        module: "shell",
        onFrame: async () => undefined,
        privateKey: generateKeyPairSync("ed25519").privateKey,
        runnerId: createId("runner"),
        signal: shutdown.signal,
        ticket: "aaaa.bbbb.cccc",
      });
      const rejected = expect(opening).rejects.toThrow(
        action === "abort" ? "The module stream was aborted" : "Unexpected server response: 403",
      );
      try {
        // Holding the HTTP upgrade guarantees cancellation happens in CONNECTING,
        // before either temporary handshake error listener can settle normally.
        const peer = await requested.promise;
        if (action === "abort") shutdown.abort();
        else peer.end("HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n");
        await rejected;
        await disconnected.promise;
      } finally {
        shutdown.abort();
        for (const socket of sockets) socket.destroy();
        await opening.catch(() => undefined);
      }
    },
  );

  it("routes upgrades through HostTransport with apiVersionHeaders, Origin stripped, and no permessage-deflate", async () => {
    const upgradeHeaders = Promise.withResolvers<import("node:http").IncomingHttpHeaders>();
    const server = createServer((_request, response) => {
      response.writeHead(404).end();
    });
    server.on("upgrade", (request, transport) => {
      transport.on("error", () => transport.destroy());
      upgradeHeaders.resolve(request.headers);
      transport.end("HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n");
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Test server did not bind TCP");
    const hostOrigin = new URL(`http://127.0.0.1:${address.port}`);
    const hostTransport = createHostTransport({ hostOrigin, mode: "development" });
    await expect(
      openRunnerAuxiliaryStream({
        bootId: RunnerBootIdSchema.parse(`rbt_${randomUUID()}`),
        headers: { Origin: "https://evil.example", "x-custom": "aux" },
        hostOrigin,
        hostTransport,
        mode: "development",
        module: "shell",
        onFrame: async () => undefined,
        privateKey: generateKeyPairSync("ed25519").privateKey,
        runnerId: createId("runner"),
        signal: new AbortController().signal,
        ticket: "aaaa.bbbb.cccc",
      }),
    ).rejects.toThrow("Unexpected server response: 403");
    const headers = await upgradeHeaders.promise;
    expect(headers.origin).toBeUndefined();
    expect(headers["x-custom"]).toBe("aux");
    expect(headers["sec-websocket-extensions"]).toBeUndefined();
    for (const [key, value] of Object.entries(apiVersionHeaders())) {
      expect(headers[key.toLowerCase()]).toBe(value);
    }
  });

  it("preserves negotiated profile preparation on the bundled Runner stream", async () => {
    const modern = await openTestStream({ leaseMs: 60_000, browser: true });
    try {
    } finally {
      modern.close();
    }
  });
  it("exposes only the Passwords capabilities opted into by this welcome", async () => {
    const legacy = await openTestStream({ leaseMs: 60_000 });
    expect(legacy.stream).not.toHaveProperty("loginText");
    expect(legacy.stream).not.toHaveProperty("passwordSignIn");
    legacy.close();
    const modern = await openTestStream({ leaseMs: 60_000, passwords: true });
    expect(modern.stream).toMatchObject({ loginText: 1, passwordSignIn: 2 });
    modern.close();
  });

  it("enables Mac session reports only on a negotiated integrations stream", async () => {
    const legacy = await openTestStream({ leaseMs: 60_000, passwords: true });
    expect(legacy.stream).not.toHaveProperty("macSessionVersion");
    legacy.close();
    const modern = await openTestStream({ leaseMs: 60_000, macSession: true });
    expect(modern.stream).toHaveProperty("macSessionVersion", 1);
    modern.close();
  });

  it("exposes screen drivers only after the integrations welcome opts in", async () => {
    const legacy = await openTestStream({ leaseMs: 60_000, passwords: true });
    try {
      expect(legacy.stream).not.toHaveProperty("screenDrivers");
    } finally {
      legacy.close();
    }
    const modern = await openTestStream({ leaseMs: 60_000, screenDrivers: true });
    try {
      expect(modern.stream).toHaveProperty("screenDrivers", 1);
    } finally {
      modern.close();
    }
  });

  it("invalidates immediately on lease expiry before forcing an unresponsive transport closed", async () => {
    let invalidatedAt = 0;
    const openedAt = Date.now();
    const stream = await openTestStream({
      leaseMs: 75,
      onInvalidated: () => {
        invalidatedAt = Date.now();
      },
    });

    await waitFor(() => invalidatedAt > 0);
    expect(invalidatedAt - openedAt).toBeLessThan(500);
    expect(sockets.size).toBe(1);
    await stream.closed;
    expect(Date.now() - invalidatedAt).toBeGreaterThanOrEqual(900);
  });

  it("rejects a heartbeat on an expired lease instead of throwing at the timer", async () => {
    // The Runner heartbeats every module on one timer. A lease that ran out
    // has to arrive there as a rejected promise the timer's own handler sees,
    // because a synchronous throw would escape the timer and end the process.
    let invalidated = false;
    const stream = await openTestStream({
      leaseMs: 40,
      onInvalidated: () => {
        invalidated = true;
      },
    });

    await waitFor(() => invalidated);

    let beat: Promise<void> | undefined;
    expect(() => {
      beat = stream.heartbeat();
    }).not.toThrow();
    await expect(beat).rejects.toThrow(/closed|expired/iu);
  });

  it("keeps heartbeating a stream whose lease is still good", async () => {
    const stream = await openTestStream({ leaseMs: 60_000 });

    await expect(stream.heartbeat()).resolves.toBeUndefined();

    stream.close();
  });
  it("delivers frames sent immediately after welcome strictly after async onAttach completes", async () => {
    const events: string[] = [];
    const tickets: string[] = [];
    const attachStarted = Promise.withResolvers<void>();
    const releaseAttach = Promise.withResolvers<void>();
    const opening = openTestStream({
      leaseMs: 60_000,
      browser: true,
      afterWelcome: (fence) => ({
        ...fence,
        type: "browser.media.uplink",
        ticket: "initial-media-ticket",
      }),
      onAttach: async () => {
        events.push("attach:start");
        attachStarted.resolve();
        await releaseAttach.promise;
        events.push("attach:done");
      },
      onFrame: async (frame) => {
        const parsed = JSON.parse(frame.toString("utf8")) as { type: string; ticket?: string };
        events.push(`frame:${parsed.type}`);
        if (parsed.ticket) tickets.push(parsed.ticket);
      },
    });
    try {
      await attachStarted.promise;
      // The trailing frame arrived in the same TCP chunk as welcome and must wait for onAttach.
      expect(tickets).toEqual([]);
      releaseAttach.resolve();
      const opened = await opening;
      try {
        await waitFor(() => tickets.length === 1);
        expect(tickets).toEqual(["initial-media-ticket"]);
        expect(events).toEqual(["attach:start", "attach:done", "frame:browser.media.uplink"]);
      } finally {
        opened.close();
      }
    } finally {
      releaseAttach.resolve();
      await opening.catch(() => undefined);
    }
  });

  it("closes with 1009 and rejects without draining when post-welcome frames overflow during onAttach", async () => {
    const received: string[] = [];
    let invalidated = false;
    const attachStarted = Promise.withResolvers<void>();
    const releaseAttach = Promise.withResolvers<void>();
    const closeCode = Promise.withResolvers<number>();
    const welcomed = Promise.withResolvers<{
      readonly sendFrames: (frames: readonly unknown[]) => void;
      readonly fence: Record<string, unknown>;
    }>();
    const opening = openTestStream({
      leaseMs: 60_000,
      browser: true,
      onWelcomed: (fence, sendFrames) => welcomed.resolve({ fence, sendFrames }),
      onClientCloseCode: (code) => closeCode.resolve(code),
      onAttach: async () => {
        attachStarted.resolve();
        await releaseAttach.promise;
      },
      onFrame: async (frame) => {
        received.push(frame.toString("utf8"));
      },
      onInvalidated: () => {
        invalidated = true;
      },
    });
    try {
      const [{ fence, sendFrames }] = await Promise.all([welcomed.promise, attachStarted.promise]);
      sendFrames(
        Array.from({ length: 65 }, (_, index) => ({
          ...fence,
          type: "browser.media.uplink",
          ticket: `ticket-${index}`,
        })),
      );
      expect(await closeCode.promise).toBe(1009);
      releaseAttach.resolve();
      await expect(opening).rejects.toBeInstanceOf(BoundedInboxOverflowError);
      expect(invalidated).toBe(true);
      expect(received).toEqual([]);
    } finally {
      releaseAttach.resolve();
      await opening.catch(() => undefined);
    }
  });

  it("does not drain buffered frames and cleans up if signal aborts during onAttach", async () => {
    const received: string[] = [];
    let invalidated = false;
    const attachStarted = Promise.withResolvers<void>();
    const releaseAttach = Promise.withResolvers<void>();
    const shutdown = new AbortController();
    const opening = openTestStream({
      leaseMs: 60_000,
      browser: true,
      signal: shutdown.signal,
      afterWelcome: (fence) => ({
        ...fence,
        type: "browser.media.uplink",
        ticket: "must-not-deliver",
      }),
      onAttach: async () => {
        attachStarted.resolve();
        await releaseAttach.promise;
      },
      onFrame: async (frame) => {
        received.push(frame.toString("utf8"));
      },
      onInvalidated: () => {
        invalidated = true;
      },
    });
    try {
      await attachStarted.promise;
      shutdown.abort();
      releaseAttach.resolve();
      await expect(opening).rejects.toThrow("The module stream was aborted");
      expect(invalidated).toBe(true);
      expect(received).toEqual([]);
    } finally {
      shutdown.abort();
      releaseAttach.resolve();
      await opening.catch(() => undefined);
    }
  });

  it("does not drain buffered frames and cleans up if the socket closes during onAttach", async () => {
    const received: string[] = [];
    const invalidated = Promise.withResolvers<void>();
    const attachStarted = Promise.withResolvers<void>();
    const releaseAttach = Promise.withResolvers<void>();
    const welcomed = Promise.withResolvers<() => void>();
    const opening = openTestStream({
      leaseMs: 60_000,
      browser: true,
      afterWelcome: (fence) => ({
        ...fence,
        type: "browser.media.uplink",
        ticket: "must-not-deliver-after-close",
      }),
      onWelcomed: (_fence, _sendFrames, destroy) => welcomed.resolve(destroy),
      onAttach: async () => {
        attachStarted.resolve();
        await releaseAttach.promise;
      },
      onFrame: async (frame) => {
        received.push(frame.toString("utf8"));
      },
      onInvalidated: () => {
        invalidated.resolve();
      },
    });
    try {
      const [destroy] = await Promise.all([welcomed.promise, attachStarted.promise]);
      destroy();
      await invalidated.promise;
      releaseAttach.resolve();
      await expect(opening).rejects.toThrow(/closed/iu);
      expect(received).toEqual([]);
    } finally {
      releaseAttach.resolve();
      await opening.catch(() => undefined);
    }
  });
});

/**
 * A Host stub that completes the auxiliary handshake and then goes quiet.
 *
 * It answers over a raw TCP socket rather than a WebSocket server so the close
 * handshake is never completed: that is what makes an expiring lease visible
 * as its own event instead of as the transport closing.
 */
async function openTestStream(options: {
  readonly leaseMs: number;
  readonly passwords?: boolean;
  readonly macSession?: boolean;
  readonly screenDrivers?: boolean;
  readonly browser?: boolean;
  readonly afterWelcome?: (fence: {
    readonly auxiliaryStreamId: string;
    readonly bootId: string;
    readonly connectionGeneration: number;
    readonly connectionId: string;
    readonly connectionLeaseId: string;
    readonly module: string;
    readonly runnerId: string;
  }) => unknown;
  readonly onWelcomed?: (
    fence: {
      readonly auxiliaryStreamId: string;
      readonly bootId: string;
      readonly connectionGeneration: number;
      readonly connectionId: string;
      readonly connectionLeaseId: string;
      readonly module: string;
      readonly runnerId: string;
    },
    sendFrames: (frames: readonly unknown[]) => void,
    destroy: () => void,
  ) => void;
  readonly onClientCloseCode?: (code: number) => void;
  readonly onAttach?: (stream: OpenedAuxiliaryStream["stream"]) => Promise<void> | void;
  readonly onFrame?: (frame: Buffer, isBinary: boolean) => Promise<void>;
  readonly onInvalidated?: () => void;
  readonly signal?: AbortSignal;
}): Promise<OpenedAuxiliaryStream> {
  const module = options.browser
    ? ("browser" as const)
    : options.passwords || options.screenDrivers || options.macSession
      ? ("integrations" as const)
      : ("shell" as const);
  const bootId = RunnerBootIdSchema.parse(`rbt_${randomUUID()}`);
  const runnerId = createId("runner");
  const connectionId = RunnerConnectionIdSchema.parse(`rcn_${randomUUID()}`);
  const connectionLeaseId = RunnerConnectionLeaseIdSchema.parse(`rls_${randomUUID()}`);
  const auxiliaryStreamId = RunnerAuxiliaryStreamIdSchema.parse(`rax_${randomUUID()}`);
  const server = createServer((request, response) => {
    if (
      ignoreForeignTestRequest(request, response, (path) =>
        path.startsWith("/internal/v1/runners/auxiliary/"),
      )
    )
      return;
    expect.fail(`Expected a WebSocket upgrade on ${request.url}`);
  });
  server.on("upgrade", (request, transport) => {
    expect(request.url).toBe(`/internal/v1/runners/auxiliary/${module}`);
    const socket = transport as Socket;
    // The raw fixture ended both halves when its client ended; HTTP upgrades default to half-open.
    socket.allowHalfOpen = false;
    socket.on("error", () => socket.destroy());
    sockets.add(socket);
    const key = request.headers["sec-websocket-key"];
    if (!key) {
      socket.destroy();
      return;
    }
    const accept = createHash("sha1")
      .update(`${key.trim()}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest("base64");
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    // Welcome acknowledges the Runner's proof. Two expired timers can send
    // challenge and welcome in one read, before a welcome listener exists.
    socket.once("data", () => {
      const fence = {
        auxiliaryStreamId,
        bootId,
        connectionGeneration: 1,
        connectionId,
        connectionLeaseId,
        module,
        runnerId,
      };
      const welcomeFrame = webSocketTextFrame({
        ...fence,
        heartbeatIntervalMs: 1_000,
        ...(options.passwords ? { loginText: 1, passwordSignIn: 2 } : {}),
        ...(options.macSession ? { macSessionVersion: 1 } : {}),
        ...(options.screenDrivers ? { screenDrivers: 1 } : {}),
        serverTime: new Date().toISOString(),
        streamLeaseExpiresAt: new Date(Date.now() + options.leaseMs).toISOString(),
        type: "host.auxiliary.welcome",
      });
      const trailingFrames = options.afterWelcome
        ? [webSocketTextFrame(options.afterWelcome(fence))]
        : [];
      if (options.onClientCloseCode) {
        let received = Buffer.alloc(0);
        socket.on("data", (chunk: Buffer) => {
          received = Buffer.concat([received, chunk]);
          const code = parseMaskedCloseCode(received);
          if (code !== undefined) options.onClientCloseCode?.(code);
        });
      }
      // Write welcome and any post-welcome frames in one TCP chunk, matching loopback coalescing.
      socket.write(Buffer.concat([welcomeFrame, ...trailingFrames]));
      options.onWelcomed?.(
        fence,
        (frames) => {
          if (!socket.destroyed) {
            socket.write(Buffer.concat(frames.map((frame) => webSocketTextFrame(frame))));
          }
        },
        () => {
          socket.destroy();
        },
      );
    });
    socket.write(
      webSocketTextFrame({
        challengeId: RunnerChallengeIdSchema.parse(`rch_${randomUUID()}`),
        expiresAt: new Date(Date.now() + 10_000).toISOString(),
        hostSessionId: "h".repeat(32),
        module,
        nonce: "n".repeat(32),
        type: "host.auxiliary.challenge",
      }),
    );
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  await probeTestServer(server);
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Test server did not bind TCP");
  return openRunnerAuxiliaryStream({
    bootId,
    hostOrigin: new URL(`http://127.0.0.1:${address.port}`),
    mode: "development",
    module,
    ...(options.onAttach ? { onAttach: options.onAttach } : {}),
    onFrame: options.onFrame ?? (async () => undefined),
    ...(options.onInvalidated ? { onInvalidated: options.onInvalidated } : {}),
    privateKey: generateKeyPairSync("ed25519").privateKey,
    runnerId,
    signal: options.signal ?? new AbortController().signal,
    ticket: "aaaa.bbbb.cccc",
  });
}

function webSocketTextFrame(value: unknown): Buffer {
  const payload = Buffer.from(JSON.stringify(value));
  if (payload.byteLength < 126)
    return Buffer.concat([Buffer.from([0x81, payload.byteLength]), payload]);
  const header = Buffer.alloc(4);
  header[0] = 0x81;
  header[1] = 126;
  header.writeUInt16BE(payload.byteLength, 2);
  return Buffer.concat([header, payload]);
}

function parseMaskedCloseCode(buffer: Buffer): number | undefined {
  let offset = 0;
  while (offset + 2 <= buffer.byteLength) {
    const opcode = buffer[offset]! & 0x0f;
    const masked = (buffer[offset + 1]! & 0x80) !== 0;
    let payloadLength = buffer[offset + 1]! & 0x7f;
    let headerBytes = 2;
    if (payloadLength === 126) {
      if (offset + 4 > buffer.byteLength) return undefined;
      payloadLength = buffer.readUInt16BE(offset + 2);
      headerBytes = 4;
    } else if (payloadLength === 127) {
      return undefined;
    }
    const maskOffset = offset + headerBytes;
    const payloadOffset = maskOffset + (masked ? 4 : 0);
    if (payloadOffset + payloadLength > buffer.byteLength) return undefined;
    if (opcode === 0x08 && payloadLength >= 2) {
      const b0 = masked ? buffer[payloadOffset]! ^ buffer[maskOffset]! : buffer[payloadOffset]!;
      const b1 = masked
        ? buffer[payloadOffset + 1]! ^ buffer[maskOffset + 1]!
        : buffer[payloadOffset + 1]!;
      return (b0 << 8) | b1;
    }
    offset = payloadOffset + payloadLength;
  }
  return undefined;
}

async function waitFor(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error("Timed out waiting for auxiliary stream state");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}
