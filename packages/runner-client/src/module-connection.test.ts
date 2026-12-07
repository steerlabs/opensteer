import { createId } from "@opensteer/core";
import { apiVersionHeaders } from "@opensteer/deployment-authority";
import {
  HostToRunnerMessageSchema,
  RunnerAuxiliaryStreamIdSchema,
  RunnerBootIdSchema,
  RunnerChallengeIdSchema,
  RunnerConnectionIdSchema,
  RunnerConnectionLeaseIdSchema,
  runnerEnvironmentIds,
  RunnerToHostMessageSchema,
  type RunnerConnectionFence,
  type RunnerDescriptor,
} from "@opensteer/protocol";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocketServer } from "ws";
import { moduleReadiness } from "./fence-ledger.js";
import { createHostTransport } from "./host-transport.js";
import { RunnerModuleConnection, type RunnerModuleStream } from "./module-connection.js";

const stopping: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const stop of stopping.splice(0).reverse()) await stop();
});

describe("RunnerModuleConnection", () => {
  it.each([false, true])(
    "propagates screen-driver negotiation on a module-only connection: %s",
    async (negotiated) => {
      const host = await startHostStub({
        module: "integrations",
        screenDrivers: negotiated,
        streamLeaseMs: () => 120_000,
        onAuxiliaryClose: () => undefined,
      });
      const streams: RunnerModuleStream[] = [];
      const connection = moduleConnection(
        host.url,
        {
          logger: { error: () => undefined, info: () => undefined },
          onStream: (stream) => {
            streams.push(stream);
          },
          onStreamClosed: () => undefined,
        },
        "integrations",
      );
      const stop = new AbortController();
      const run = connection.run(stop.signal);
      stopping.push(async () => {
        stop.abort();
        await run;
      });
      await vi.waitFor(() => expect(streams).toHaveLength(1), { timeout: 2000 });
      if (negotiated) expect(streams[0]).toHaveProperty("screenDrivers", 1);
      else expect(streams[0]).not.toHaveProperty("screenDrivers");
    },
  );

  it("reconnects the module stream after its lease runs out", async () => {
    // The Host stops renewing the stream lease while the module runtime is
    // down. That must read as a disconnect: the stream closes, the run loop
    // backs off, and the next stream the Host offers is adopted normally.
    const auxiliaryCloseCodes: number[] = [];
    const streams: RunnerModuleStream[] = [];
    let streamsClosed = 0;
    const host = await startHostStub({
      // The first stream's lease is already nearly gone; the second is healthy.
      streamLeaseMs: (attempt) => (attempt === 1 ? 60 : 120_000),
      onAuxiliaryClose: (code) => auxiliaryCloseCodes.push(code),
    });
    const errors: string[] = [];
    const connection = moduleConnection(host.url, {
      logger: {
        error: (message) => errors.push(message),
        info: () => undefined,
      },
      onStream: (stream) => void streams.push(stream),
      onStreamClosed: () => {
        streamsClosed += 1;
      },
    });
    const stop = new AbortController();
    const run = connection.run(stop.signal);
    stopping.push(async () => {
      stop.abort();
      await run;
    });

    await waitFor(() => streams.length >= 2, 10_000);

    // The expired stream was closed with its own reason rather than dragged
    // down by a failure, and the replacement fences a different stream.
    expect(auxiliaryCloseCodes[0]).toBe(4000);
    expect(streamsClosed).toBeGreaterThanOrEqual(1);
    expect(streams[1]?.fence.auxiliaryStreamId).not.toBe(streams[0]?.fence.auxiliaryStreamId);
    expect(errors).toContain("Runner module connection closed");
  }, 20_000);
  it("buffers post-welcome frames sent while onStream is still attaching", async () => {
    const events: string[] = [];
    const tickets: string[] = [];
    const attachStarted = Promise.withResolvers<void>();
    const afterWelcomeSent = Promise.withResolvers<void>();
    const releaseAttach = Promise.withResolvers<void>();
    const host = await startHostStub({
      streamLeaseMs: () => 120_000,
      onAuxiliaryClose: () => undefined,
      afterWelcome: (auxiliaryFence) => ({
        ...auxiliaryFence,
        type: "browser.media.uplink",
        ticket: "module-initial-ticket",
      }),
      onAfterWelcomeSent: () => afterWelcomeSent.resolve(),
    });
    const connection = moduleConnection(host.url, {
      logger: { error: () => undefined, info: () => undefined },
      onStream: async () => {
        events.push("onStream:start");
        attachStarted.resolve();
        await releaseAttach.promise;
        events.push("onStream:done");
      },
      onStreamFrame: async (frame) => {
        const parsed = JSON.parse(frame.toString("utf8")) as { type: string; ticket?: string };
        events.push(`frame:${parsed.type}`);
        if (parsed.ticket) tickets.push(parsed.ticket);
      },
      onStreamClosed: () => undefined,
    });
    const stop = new AbortController();
    const run = connection.run(stop.signal);
    stopping.push(async () => {
      releaseAttach.resolve();
      stop.abort();
      await run;
    });
    try {
      await Promise.all([attachStarted.promise, afterWelcomeSent.promise]);
      expect(tickets).toEqual([]);
      releaseAttach.resolve();
      await waitFor(() => tickets.length === 1);
      expect(tickets).toEqual(["module-initial-ticket"]);
      expect(events).toEqual(["onStream:start", "onStream:done", "frame:browser.media.uplink"]);
    } finally {
      releaseAttach.resolve();
    }
  });

  it("closes with 1009 and skips buffered frames when auxiliary queue overflows during onStream", async () => {
    const received: string[] = [];
    const attachStarted = Promise.withResolvers<void>();
    const releaseAttach = Promise.withResolvers<void>();
    const closedCode = Promise.withResolvers<number>();
    const streamClosed = Promise.withResolvers<void>();
    const welcomed = Promise.withResolvers<{
      readonly fence: Record<string, unknown>;
      readonly send: (frames: readonly unknown[]) => void;
    }>();
    let attemptCount = 0;
    const host = await startHostStub({
      immediate: true,
      streamLeaseMs: () => 120_000,
      onAuxiliaryClose: (code) => {
        if (attemptCount === 1) closedCode.resolve(code);
      },
      onAuxiliaryWelcomed: (auxiliaryFence, send) => {
        welcomed.resolve({ fence: auxiliaryFence, send });
      },
    });
    const stop = new AbortController();
    const connection = moduleConnection(host.url, {
      logger: { error: () => undefined, info: () => undefined },
      onStream: async () => {
        attemptCount += 1;
        if (attemptCount === 1) {
          attachStarted.resolve();
          await releaseAttach.promise;
        }
      },
      onStreamFrame: async (frame) => {
        received.push(frame.toString("utf8"));
      },
      onStreamClosed: () => {
        if (attemptCount === 1) {
          stop.abort();
          streamClosed.resolve();
        }
      },
    });
    const run = connection.run(stop.signal);
    stopping.push(async () => {
      releaseAttach.resolve();
      stop.abort();
      await run;
    });
    try {
      const [{ fence, send }] = await Promise.all([welcomed.promise, attachStarted.promise]);
      send(
        Array.from({ length: 65 }, (_, index) => ({
          ...fence,
          type: "browser.media.uplink",
          ticket: `overflow-${index}`,
        })),
      );
      expect(await closedCode.promise).toBe(1009);
      releaseAttach.resolve();
      await streamClosed.promise;
      await run;
      expect(received).toEqual([]);
    } finally {
      releaseAttach.resolve();
    }
  });

  it("does not drain buffered auxiliary frames when the stream lease expires during onStream", async () => {
    vi.useFakeTimers({
      toFake: ["Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval"],
    });
    const received: string[] = [];
    const auxiliaryCloseCodes: number[] = [];
    const attachStarted = Promise.withResolvers<void>();
    const afterWelcomeSent = Promise.withResolvers<void>();
    const releaseAttach = Promise.withResolvers<void>();
    const streamClosed = Promise.withResolvers<void>();
    const closeObserved = Promise.withResolvers<void>();
    let attempts = 0;
    const host = await startHostStub({
      immediate: true,
      streamLeaseMs: () => 5_000,
      onAuxiliaryClose: (code) => {
        auxiliaryCloseCodes.push(code);
        closeObserved.resolve();
      },
      afterWelcome: (auxiliaryFence) => ({
        ...auxiliaryFence,
        type: "browser.media.uplink",
        ticket: "expired-stream-ticket",
      }),
      onAfterWelcomeSent: () => afterWelcomeSent.resolve(),
    });
    const stop = new AbortController();
    const connection = moduleConnection(host.url, {
      logger: { error: () => undefined, info: () => undefined },
      onStream: async () => {
        attempts += 1;
        if (attempts === 1) {
          attachStarted.resolve();
          await releaseAttach.promise;
        }
      },
      onStreamFrame: async (frame) => {
        received.push(frame.toString("utf8"));
      },
      onStreamClosed: () => {
        if (attempts === 1) {
          stop.abort();
          streamClosed.resolve();
        }
      },
    });
    const run = connection.run(stop.signal);
    stopping.push(async () => {
      releaseAttach.resolve();
      stop.abort();
      await run;
    });
    try {
      await Promise.all([attachStarted.promise, afterWelcomeSent.promise]);
      await vi.advanceTimersByTimeAsync(5_500);
      releaseAttach.resolve();
      await streamClosed.promise;
      await closeObserved.promise;
      await run;
      expect(auxiliaryCloseCodes[0]).toBe(4000);
      expect(received).toEqual([]);
    } finally {
      releaseAttach.resolve();
      vi.useRealTimers();
    }
  });

  it("does not hang or drain buffered frames when signal aborts during onStream", async () => {
    const received: string[] = [];
    const attachStarted = Promise.withResolvers<void>();
    const afterWelcomeSent = Promise.withResolvers<void>();
    const releaseAttach = Promise.withResolvers<void>();
    const host = await startHostStub({
      immediate: true,
      streamLeaseMs: () => 120_000,
      onAuxiliaryClose: () => undefined,
      afterWelcome: (auxiliaryFence) => ({
        ...auxiliaryFence,
        type: "browser.media.uplink",
        ticket: "aborted-stream-ticket",
      }),
      onAfterWelcomeSent: () => afterWelcomeSent.resolve(),
    });
    const connection = moduleConnection(host.url, {
      logger: { error: () => undefined, info: () => undefined },
      onStream: async () => {
        attachStarted.resolve();
        await releaseAttach.promise;
      },
      onStreamFrame: async (frame) => {
        received.push(frame.toString("utf8"));
      },
      onStreamClosed: () => undefined,
    });
    const stop = new AbortController();
    const run = connection.run(stop.signal);
    stopping.push(async () => {
      releaseAttach.resolve();
      stop.abort();
      await run;
    });
    try {
      await Promise.all([attachStarted.promise, afterWelcomeSent.promise]);
      stop.abort();
      releaseAttach.resolve();
      await run;
      expect(received).toEqual([]);
    } finally {
      releaseAttach.resolve();
    }
  });

  it("stops draining buffered auxiliary frames after an invalid frame", async () => {
    const received: string[] = [];
    const attachStarted = Promise.withResolvers<void>();
    const afterWelcomeSent = Promise.withResolvers<void>();
    const releaseAttach = Promise.withResolvers<void>();
    const closedCode = Promise.withResolvers<number>();
    const streamClosed = Promise.withResolvers<void>();
    const host = await startHostStub({
      immediate: true,
      streamLeaseMs: () => 120_000,
      onAuxiliaryClose: (code) => closedCode.resolve(code),
      afterWelcomeFrames: (auxiliaryFence) => [
        "{not-json",
        {
          ...auxiliaryFence,
          type: "browser.media.uplink",
          ticket: "must-not-dispatch-after-invalid",
        },
      ],
      onAfterWelcomeSent: () => afterWelcomeSent.resolve(),
    });
    const stop = new AbortController();
    const connection = moduleConnection(host.url, {
      logger: { error: () => undefined, info: () => undefined },
      onStream: async () => {
        attachStarted.resolve();
        await releaseAttach.promise;
      },
      onStreamFrame: async (frame) => {
        received.push(frame.toString("utf8"));
      },
      onStreamClosed: () => {
        stop.abort();
        streamClosed.resolve();
      },
    });
    const run = connection.run(stop.signal);
    stopping.push(async () => {
      releaseAttach.resolve();
      stop.abort();
      await run;
    });
    try {
      await Promise.all([attachStarted.promise, afterWelcomeSent.promise]);
      releaseAttach.resolve();
      await streamClosed.promise;
      expect(await closedCode.promise).toBe(1008);
      await run;
      expect(received).toEqual([]);
    } finally {
      releaseAttach.resolve();
    }
  });

  it.each(["invalid-schema", "host.error", "host.challenge"] as const)(
    "stops draining buffered primary frames after %s",
    async (kind) => {
      const receivedAux: string[] = [];
      const attachStarted = Promise.withResolvers<void>();
      const afterWelcomeSent = Promise.withResolvers<void>();
      const afterPrimarySent = Promise.withResolvers<void>();
      const releaseAttach = Promise.withResolvers<void>();
      const streamClosed = Promise.withResolvers<void>();
      const parseSpy = vi.spyOn(HostToRunnerMessageSchema, "safeParse");
      const host = await startHostStub({
        immediate: true,
        streamLeaseMs: () => 120_000,
        onAuxiliaryClose: () => undefined,
        afterTicketPrimaryFrames: (primaryFence) => [
          kind === "invalid-schema"
            ? { type: "not.a.real.host.message" }
            : kind === "host.error"
              ? {
                  error: { code: "forbidden", message: "boom", retryable: false },
                  type: "host.error",
                }
              : {
                  challengeId: RunnerChallengeIdSchema.parse(`rch_${randomUUID()}`),
                  expiresAt: new Date(Date.now() + 30_000).toISOString(),
                  hostSessionId: randomUUID(),
                  nonce: randomUUID(),
                  proofFormatVersion: 2,
                  type: "host.challenge",
                },
          {
            ...primaryFence,
            connectionLeaseExpiresAt: new Date(Date.now() + 240_000).toISOString(),
            serverTime: new Date().toISOString(),
            type: "host.connection.lease-renewed",
          },
        ],
        onAfterPrimaryFramesSent: () => afterPrimarySent.resolve(),
        afterWelcome: (auxiliaryFence) => ({
          ...auxiliaryFence,
          type: "browser.media.uplink",
          ticket: "must-not-run-after-primary-terminal",
        }),
        onAfterWelcomeSent: () => afterWelcomeSent.resolve(),
      });
      const stop = new AbortController();
      const connection = moduleConnection(host.url, {
        logger: { error: () => undefined, info: () => undefined },
        onStream: async () => {
          attachStarted.resolve();
          await releaseAttach.promise;
        },
        onStreamFrame: async (frame) => {
          receivedAux.push(frame.toString("utf8"));
        },
        onStreamClosed: () => {
          stop.abort();
          streamClosed.resolve();
        },
      });
      const run = connection.run(stop.signal);
      stopping.push(async () => {
        releaseAttach.resolve();
        stop.abort();
        await run;
      });
      try {
        await Promise.all([
          attachStarted.promise,
          afterWelcomeSent.promise,
          afterPrimarySent.promise,
        ]);
        releaseAttach.resolve();
        await streamClosed.promise;
        await run;
        expect(parseSpy).toHaveBeenCalledTimes(1);
        expect(receivedAux).toEqual([]);
      } finally {
        releaseAttach.resolve();
        parseSpy.mockRestore();
      }
    },
  );

  it("routes primary and auxiliary upgrades through HostTransport with apiVersionHeaders and Origin stripped", async () => {
    const seenHeaders: import("node:http").IncomingHttpHeaders[] = [];
    const host = createServer((_request, response) => {
      response.writeHead(404).end();
    });
    const received = Promise.withResolvers<void>();
    host.on("upgrade", (request, socket) => {
      socket.on("error", () => socket.destroy());
      seenHeaders.push(request.headers);
      socket.end("HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n");
      received.resolve();
    });
    await new Promise<void>((resolve) => host.listen(0, "127.0.0.1", resolve));
    const address = host.address() as AddressInfo;
    const hostOrigin = new URL(`http://127.0.0.1:${address.port}`);
    const hostTransport = createHostTransport({ hostOrigin, mode: "development" });
    const connection = moduleConnection(hostOrigin, {
      headers: { Origin: "https://evil.example", "x-module": "yes" },
      hostTransport,
      logger: { error: () => undefined, info: () => undefined },
      onStream: () => undefined,
      onStreamClosed: () => undefined,
    });
    const stop = new AbortController();
    const run = connection.run(stop.signal);
    stopping.push(async () => {
      stop.abort();
      await run;
      host.closeAllConnections();
      await new Promise<void>((resolve) => host.close(() => resolve()));
    });
    await received.promise;
    stop.abort();
    await run;
    expect(seenHeaders.length).toBeGreaterThanOrEqual(1);
    const [headers] = seenHeaders;
    expect(headers!.origin).toBeUndefined();
    expect(headers!["x-module"]).toBe("yes");
    expect(headers!["sec-websocket-extensions"]).toBeUndefined();
    for (const [key, value] of Object.entries(apiVersionHeaders())) {
      expect(headers![key.toLowerCase()]).toBe(value);
    }
  });
});

function moduleConnection(
  hostOrigin: URL,
  overrides: Pick<
    ConstructorParameters<typeof RunnerModuleConnection>[0],
    "logger" | "onStream" | "onStreamClosed"
  > &
    Partial<
      Pick<
        ConstructorParameters<typeof RunnerModuleConnection>[0],
        "headers" | "hostTransport" | "onStreamFrame"
      >
    >,
  module: "browser" | "integrations" = "browser",
): RunnerModuleConnection {
  const pair = generateKeyPairSync("ed25519");
  const runnerId = createId("runner");
  const bootId = RunnerBootIdSchema.parse(`rbt_${randomUUID()}`);
  const identity = {
    createdAt: new Date().toISOString(),
    environmentId: createId("environment"),
    lastConnectionGeneration: 0,
    privateKey: pair.privateKey,
    publicKey: pair.publicKey,
    publicKeyPem: pair.publicKey.export({ format: "pem", type: "spki" }).toString(),
    runnerId,
    version: 3 as const,
  };
  return new RunnerModuleConnection({
    bootId,
    descriptor: (current): RunnerDescriptor => ({
      bootId,
      capabilities: [],
      modules:
        module === "browser"
          ? { browser: { wireVersion: 2, runtimeId: "browser-runtime-test" } }
          : { integrations: { platform: "darwin", protocolVersion: 6, screenDrivers: 1 } },
      name: "Browser runtime",
      runnerId: current.runnerId,
      runnerKind: "managed",
      runtimeVersion: "0.0.0",
    }),
    enrollmentToken: "r".repeat(32),
    hostOrigin,
    identity,
    identityStore: {
      acceptHostConnection: async ({ connectionGeneration }) => ({
        ...identity,
        lastConnectionGeneration: connectionGeneration,
      }),
    },
    module,
    mode: "development",
    onStreamFrame: async () => undefined,
    readiness: () => moduleReadiness(module, "ready"),
    ...overrides,
  });
}

/**
 * A Host that welcomes the Runner and hands it one module stream per attempt.
 *
 * The lease it puts on each stream is the whole point: the first one runs out
 * under the Runner, and the Runner has to come back for the second.
 */
async function startHostStub(options: {
  readonly immediate?: boolean;
  readonly module?: "browser" | "integrations";
  readonly screenDrivers?: boolean;
  readonly afterTicketPrimaryFrames?: (
    fence: RunnerConnectionFence,
  ) => readonly (string | unknown)[];
  readonly onAfterPrimaryFramesSent?: () => void;
  readonly afterWelcome?: (
    fence: RunnerConnectionFence & {
      readonly auxiliaryStreamId: string;
      readonly module: "browser" | "integrations";
    },
  ) => unknown;
  readonly afterWelcomeFrames?: (
    fence: RunnerConnectionFence & {
      readonly auxiliaryStreamId: string;
      readonly module: "browser" | "integrations";
    },
  ) => readonly (string | unknown)[];
  readonly onAuxiliaryWelcomed?: (
    fence: RunnerConnectionFence & {
      readonly auxiliaryStreamId: string;
      readonly module: "browser" | "integrations";
    },
    send: (frames: readonly (string | unknown)[]) => void,
  ) => void;
  readonly onAfterWelcomeSent?: () => void;
  readonly onAuxiliaryClose: (code: number) => void;
  readonly streamLeaseMs: (attempt: number) => number;
}): Promise<{ readonly url: URL }> {
  const module = options.module ?? "browser";
  const schedule = (fn: () => void) => {
    if (options.immediate) fn();
    else setTimeout(fn, 5);
  };
  const server = createServer();
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  const address = server.address() as AddressInfo;
  const webSockets = new WebSocketServer({ perMessageDeflate: false, server });
  let attempts = 0;
  let fence: RunnerConnectionFence | undefined;
  webSockets.on("connection", (socket, request) => {
    if (request.url !== "/internal/v1/runners") {
      const attempt = (attempts += 1);
      socket.on("close", (code) => options.onAuxiliaryClose(code));
      // The stream attaches its reader after the socket opens, so a frame sent
      // in the same breath as the handshake can be missed.
      schedule(() => {
        socket.send(
          JSON.stringify({
            challengeId: RunnerChallengeIdSchema.parse(`rch_${randomUUID()}`),
            expiresAt: new Date(Date.now() + 30_000).toISOString(),
            hostSessionId: "h".repeat(32),
            module,
            nonce: "n".repeat(32),
            type: "host.auxiliary.challenge",
          }),
        );
      });
      socket.once("message", () => {
        schedule(() => {
          const auxiliaryFence = {
            ...fence!,
            auxiliaryStreamId: RunnerAuxiliaryStreamIdSchema.parse(`rax_${randomUUID()}`),
            module,
          };
          socket.send(
            JSON.stringify({
              ...auxiliaryFence,
              ...(options.screenDrivers ? { screenDrivers: 1 } : {}),
              heartbeatIntervalMs: 60_000,
              serverTime: new Date().toISOString(),
              streamLeaseExpiresAt: new Date(
                Date.now() + options.streamLeaseMs(attempt),
              ).toISOString(),
              type: "host.auxiliary.welcome",
            }),
            () => {
              options.onAuxiliaryWelcomed?.(auxiliaryFence, (frames) => {
                for (const item of frames) {
                  if (socket.readyState !== socket.OPEN) return;
                  socket.send(typeof item === "string" ? item : JSON.stringify(item));
                }
              });
              const trailing = options.afterWelcomeFrames
                ? options.afterWelcomeFrames(auxiliaryFence)
                : options.afterWelcome
                  ? [options.afterWelcome(auxiliaryFence)]
                  : [];
              if (trailing.length === 0) {
                options.onAfterWelcomeSent?.();
                return;
              }
              let remaining = trailing.length;
              for (const item of trailing) {
                if (socket.readyState !== socket.OPEN) {
                  options.onAfterWelcomeSent?.();
                  return;
                }
                socket.send(typeof item === "string" ? item : JSON.stringify(item), () => {
                  remaining -= 1;
                  if (remaining === 0) options.onAfterWelcomeSent?.();
                });
              }
            },
          );
        });
      });
      return;
    }
    // The Runner attaches its reader after the socket opens, so a challenge
    // written in the same breath as the handshake would be missed.
    schedule(() => {
      socket.send(
        JSON.stringify({
          challengeId: RunnerChallengeIdSchema.parse(`rch_${randomUUID()}`),
          expiresAt: new Date(Date.now() + 30_000).toISOString(),
          hostSessionId: randomUUID(),
          nonce: randomUUID(),
          proofFormatVersion: 2,
          type: "host.challenge",
        }),
      );
    });
    socket.on("message", (raw) => {
      const message = RunnerToHostMessageSchema.parse(JSON.parse(raw.toString("utf8")));
      if (message.type === "runner.enroll" || message.type === "runner.authenticate") {
        fence = {
          bootId: message.descriptor.bootId,
          connectionGeneration: 1,
          connectionId: RunnerConnectionIdSchema.parse(`rcn_${randomUUID()}`),
          connectionLeaseId: RunnerConnectionLeaseIdSchema.parse(`rls_${randomUUID()}`),
          runnerId: message.descriptor.runnerId,
        };
        socket.send(
          JSON.stringify({
            ...fence,
            allowedModules: [module],
            connectionLeaseExpiresAt: new Date(Date.now() + 120_000).toISOString(),
            environmentIds: runnerEnvironmentIds(message.descriptor),
            heartbeatIntervalMs: 60_000,
            serverTime: new Date().toISOString(),
            type: "host.welcome",
          }),
        );
        return;
      }
      if (message.type === "runner.auxiliary.ticket-request") {
        socket.send(
          JSON.stringify({
            ...fence,
            expiresAt: new Date(Date.now() + 60_000).toISOString(),
            module: message.module,
            requestId: message.requestId,
            ticket: "ticket.for.browser",
            type: "host.auxiliary.ticket",
          }),
          () => {
            const trailing = options.afterTicketPrimaryFrames?.(fence!) ?? [];
            if (trailing.length === 0) {
              options.onAfterPrimaryFramesSent?.();
              return;
            }
            let remaining = trailing.length;
            for (const item of trailing) {
              if (socket.readyState !== socket.OPEN) {
                options.onAfterPrimaryFramesSent?.();
                return;
              }
              socket.send(typeof item === "string" ? item : JSON.stringify(item), () => {
                remaining -= 1;
                if (remaining === 0) options.onAfterPrimaryFramesSent?.();
              });
            }
          },
        );
      }
    });
  });
  stopping.push(async () => {
    for (const client of webSockets.clients) client.terminate();
    await new Promise<void>((resolve) => webSockets.close(() => resolve()));
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  return { url: new URL(`http://127.0.0.1:${address.port}`) };
}

async function waitFor(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error("Timed out waiting for the module connection");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
