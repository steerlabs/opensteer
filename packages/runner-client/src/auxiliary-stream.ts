import type { RunnerId, RuntimeMode } from "@opensteer/core";
import {
  RunnerAuxiliaryWelcomeSchema,
  type RunnerAuxiliaryFrameFence,
  type RunnerAuxiliaryModule,
  type RunnerBootId,
} from "@opensteer/protocol";
import type { KeyObject } from "node:crypto";
import WebSocket from "ws";
import { answerAuxiliaryChallenge, RunnerAuxiliaryFenceLedger } from "./auxiliary-connection.js";
import {
  FencedInboundDispatcher,
  parseInboundAuxiliaryFrame,
  type InboundAuxiliaryFrame,
} from "./fenced-dispatch.js";
import { createHostTransport, type HostTransport } from "./host-transport.js";
import type { RunnerModuleStream } from "./module-connection.js";
import { SocketFrameQueue } from "./socket-frame-queue.js";

const defaultMaxAuxiliaryPayloadBytes = 8 * 1024 * 1024 + 16 * 1024;
const handshakeTimeoutMs = 15_000;
const transportCloseWaitMs = 1_000;

export interface OpenedAuxiliaryStream {
  readonly closed: Promise<void>;
  readonly stream: RunnerModuleStream;
  close(code?: number, reason?: string): void;
  heartbeat(): Promise<void>;
}

/**
 * Opens one module stream beside an already-authenticated primary connection.
 *
 * The ticket came from that primary connection and names it; this proves the
 * Runner key over the Host's fresh challenge so the ticket alone is never
 * enough. Everything after the welcome is the module's own protocol.
 */
export async function openRunnerAuxiliaryStream(options: {
  readonly bootId: RunnerBootId;
  readonly headers?: Readonly<Record<string, string>> | undefined;
  readonly hostOrigin: URL;
  readonly hostTransport?: HostTransport | undefined;
  readonly maxPayloadBytes?: number;
  readonly module: RunnerAuxiliaryModule;
  readonly mode: RuntimeMode;
  readonly onAttach?: (stream: RunnerModuleStream) => Promise<void> | void;
  readonly onFrame: (frame: Buffer, isBinary: boolean) => Promise<void>;
  readonly onInvalidated?: (reason: Error) => Promise<void> | void;
  readonly privateKey: KeyObject;
  readonly runnerId: RunnerId;
  readonly signal: AbortSignal;
  readonly ticket: string;
}): Promise<OpenedAuxiliaryStream> {
  const hostTransport =
    options.hostTransport ??
    createHostTransport({
      hostOrigin: options.hostOrigin,
      mode: options.mode,
    });
  const socket = hostTransport.webSocket(`/internal/v1/runners/auxiliary/${options.module}`, {
    ...(options.headers ? { headers: options.headers } : {}),
    maxPayload: options.maxPayloadBytes ?? defaultMaxAuxiliaryPayloadBytes,
  });
  // Closing a CONNECTING socket emits an error asynchronously, after abort has
  // removed the temporary handshake listeners. Keep an owner for that event;
  // operation listeners still reject their promises on transport failures.
  socket.on("error", () => undefined);
  // Own `"message"` from the moment the socket exists so frames sent right after
  // the challenge or welcome (even in the same TCP read or during `onAttach`) are
  // buffered rather than dropped before steady-state dispatch begins.
  const frames = new SocketFrameQueue(socket, {
    closeMessage: "The module stream closed during its handshake",
    overflowCloseReason: "module input queue exceeded",
  });
  const fence = new RunnerAuxiliaryFenceLedger();
  let welcome: ReturnType<typeof RunnerAuxiliaryWelcomeSchema.parse>;
  try {
    await waitForOpen(socket, options.signal);
    const challenge = await frames.next(
      options.signal,
      handshakeTimeoutMs,
      "Host did not challenge the stream",
      "The module stream was aborted",
    );
    const proof = answerAuxiliaryChallenge(
      {
        bootId: options.bootId,
        module: options.module,
        privateKey: options.privateKey,
        runnerId: options.runnerId,
        ticket: options.ticket,
      },
      parseJson(challenge.data),
    );
    await send(socket, JSON.stringify(proof), false);
    const welcomeFrame = await frames.next(
      options.signal,
      handshakeTimeoutMs,
      "Host did not welcome the stream",
      "The module stream was aborted",
    );
    const parsed = parseJson(welcomeFrame.data);
    const rejection = parsed as { readonly type?: unknown; readonly error?: { message?: string } };
    if (rejection.type === "host.auxiliary.rejected") {
      socket.close(4003, "module stream refused");
      throw new Error(
        `Host refused the ${options.module} stream: ${rejection.error?.message ?? "unknown"}`,
      );
    }
    welcome = RunnerAuxiliaryWelcomeSchema.parse(parsed);
    fence.adopt(welcome);
  } catch (error) {
    frames.dispose();
    throw error;
  }
  let terminateTimer: NodeJS.Timeout | undefined;
  const dispatcher = new FencedInboundDispatcher({
    accepts: (frameFence: RunnerAuxiliaryFrameFence) => fence.accepts(frameFence),
    fence: (frame: InboundAuxiliaryFrame) => frame.fence,
    handle: async (frame: InboundAuxiliaryFrame) => {
      if (frame.renewal) {
        fence.renew(frame.renewal.streamLeaseExpiresAt);
        return;
      }
      await options.onFrame(frame.frame, false);
    },
  });
  let invalidation: Promise<void> | undefined;
  let invalidationReason: Error | undefined;
  const invalidate = (reason: Error): Promise<void> => {
    if (invalidation) return invalidation;
    invalidationReason = reason;
    frames.dispose(reason);
    let moduleCleanup: Promise<void>;
    try {
      moduleCleanup = Promise.resolve(options.onInvalidated?.(reason));
    } catch (error) {
      moduleCleanup = Promise.reject(error);
    }
    invalidation = Promise.allSettled([dispatcher.abortAndDrain(reason), moduleCleanup]).then(
      () => undefined,
    );
    return invalidation;
  };
  const closeTransport = (code: number, reason: string): void => {
    if (socket.readyState === WebSocket.CONNECTING) socket.terminate();
    else if (socket.readyState === WebSocket.OPEN) socket.close(code, reason);
    if (socket.readyState !== WebSocket.CLOSED && !terminateTimer) {
      terminateTimer = setTimeout(() => socket.terminate(), transportCloseWaitMs);
      terminateTimer.unref();
    }
  };
  // A lease that runs out is this stream ending, not an error a caller has to
  // catch: the ledger that owns the lease says so once, here, and the stream
  // tears down exactly as it would for any other close. Whoever supervises
  // this stream reopens it when the peer comes back.
  fence.onLeaseExpired((reason) => {
    void invalidate(reason);
    closeTransport(4000, "module stream lease expired");
  });
  const closed = new Promise<void>((resolve) => {
    socket.once("close", () => {
      fence.release();
      if (terminateTimer) clearTimeout(terminateTimer);
      void invalidate(frames.ended ?? new Error("Runner auxiliary stream closed")).then(() =>
        resolve(),
      );
    });
  });
  const stream: RunnerModuleStream = {
    ...(welcome.screenDrivers === 1 ? { screenDrivers: 1 } : {}),
    ...(welcome.screenDriverStandby === 1 ? { screenDriverStandby: 1 } : {}),
    ...(welcome.loginText === 1 ? { loginText: 1 } : {}),
    ...(welcome.macSessionVersion === 1 ? { macSessionVersion: 1 } : {}),
    ...(welcome.computerUseDriver === 12 ? { computerUseDriver: 12 } : {}),
    ...(welcome.passwordSignIn === 2 ? { passwordSignIn: 2 } : {}),
    ...(welcome.browserWireVersion ? { browserWireVersion: welcome.browserWireVersion } : {}),
    ...(welcome.passkeys === 1 ? { passkeys: 1 } : {}),
    ...(welcome.deliveryWake === 1 ? { deliveryWake: 1 } : {}),
    browserAttachPublicKeys: welcome.browserAttachPublicKeys,
    fence: fence.fence,
    send: (frame, binary) => send(socket, frame, binary),
  };
  const assertStreamAlive = async (): Promise<void> => {
    if (options.signal.aborted) {
      const reason = new Error("The module stream was aborted");
      fence.release();
      closeTransport(1000, "module stream aborted");
      await invalidate(reason);
      throw reason;
    }
    if (fence.expired) {
      const reason = new Error("The auxiliary stream lease has expired");
      fence.release();
      closeTransport(4000, "module stream lease expired");
      await invalidate(reason);
      throw reason;
    }
    if (invalidation) {
      fence.release();
      await invalidation;
      throw invalidationReason ?? new Error("Runner auxiliary stream closed");
    }
    if (frames.ended || socket.readyState !== WebSocket.OPEN) {
      const reason = frames.ended ?? new Error("Runner auxiliary stream closed");
      fence.release();
      closeTransport(1000, "module stream closed");
      await invalidate(reason);
      throw reason;
    }
  };
  await assertStreamAlive();
  if (options.onAttach) {
    try {
      await options.onAttach(stream);
    } catch (error) {
      const reason = error instanceof Error ? error : new Error("Module attach failed");
      fence.release();
      closeTransport(1011, "module attach failed");
      await invalidate(reason);
      throw error;
    }
    await assertStreamAlive();
  }
  frames.drainTo(({ data, isBinary }) => {
    try {
      const frame = parseInboundAuxiliaryFrame(data, isBinary);
      void dispatcher.dispatch(frame).catch(() => {
        const reason = new Error("Runner auxiliary module frame failed");
        void invalidate(reason);
        closeTransport(1011, "module frame failed");
      });
    } catch {
      const reason = new Error("Runner auxiliary module frame was invalid");
      void invalidate(reason);
      closeTransport(1008, "invalid module frame");
    }
  });
  return {
    close: (code = 1000, reason = "module stream closed") => {
      void invalidate(new Error(reason));
      closeTransport(code, reason);
    },
    closed,
    // Async on purpose: stamping the fence is part of the operation, so a
    // stream whose lease has run out rejects here like any other closed
    // stream. A synchronous throw would escape the caller's heartbeat timer.
    heartbeat: async () => {
      await send(
        socket,
        JSON.stringify({
          ...fence.fence,
          sentAt: fence.heartbeatTimestamp(),
          type: "runner.auxiliary.heartbeat",
        }),
        false,
      );
    },
    stream,
  };
}

function parseJson(frame: Buffer): unknown {
  try {
    return JSON.parse(frame.toString("utf8"));
  } catch (error) {
    throw new Error("The Host module frame is not valid JSON", { cause: error });
  }
}

function send(socket: WebSocket, frame: Buffer | string, binary: boolean): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (socket.readyState !== WebSocket.OPEN) {
      reject(new Error("The module stream is closed"));
      return;
    }
    socket.send(frame, { binary }, (error) => (error ? reject(error) : resolve()));
  });
}

async function waitForOpen(socket: WebSocket, signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    socket.close();
    throw new Error("The module stream was aborted");
  }
  await new Promise<void>((resolve, reject) => {
    const abort = () => {
      socket.close();
      finish(new Error("The module stream was aborted"));
    };
    const finish = (error?: Error) => {
      signal.removeEventListener("abort", abort);
      socket.off("open", onOpen);
      socket.off("error", onError);
      if (error) reject(error);
      else resolve();
    };
    const onOpen = () => finish();
    const onError = (error: Error) => finish(error);
    signal.addEventListener("abort", abort, { once: true });
    socket.once("open", onOpen);
    socket.once("error", onError);
  });
}
