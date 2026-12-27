import type { RuntimeMode } from "@opensteer/core";
import {
  HostToRunnerMessageSchema,
  RunnerAuxiliaryRequestIdSchema,
  RunnerAuxiliaryWelcomeSchema,
  type HostToRunnerMessage,
  type RunnerAuxiliaryFrameFence,
  type RunnerAuxiliaryModule,
  type RunnerBootId,
  type RunnerConnectionFence,
  type RunnerDescriptor,
  type RunnerModuleReadinessReport,
} from "@opensteer/protocol";
import { delay } from "@opensteer/shared/delay";
import { randomUUID } from "node:crypto";
import WebSocket from "ws";
import { answerAuxiliaryChallenge, RunnerAuxiliaryFenceLedger } from "./auxiliary-connection.js";
import { RunnerConnectionFenceLedger } from "./fence-ledger.js";
import {
  FencedInboundDispatcher,
  parseInboundAuxiliaryFrame,
  type InboundAuxiliaryFrame,
} from "./fenced-dispatch.js";
import { createHostTransport, type HostTransport } from "./host-transport.js";
import type { FileRunnerIdentityStore, RunnerIdentity } from "./identity.js";
import { runnerEnrollmentCredential, runnerIdentityProof } from "./proof.js";
import { SocketFrameQueue } from "./socket-frame-queue.js";

const defaultMaxPrimaryPayloadBytes = 4 * 1024 * 1024;
const defaultMaxAuxiliaryPayloadBytes = 8 * 1024 * 1024 + 16 * 1024;
const handshakeTimeoutMs = 15_000;
const maximumReconnectDelayMs = 30_000;

type PostAuthenticationHostMessage = Exclude<
  HostToRunnerMessage,
  { readonly type: "host.challenge" | "host.error" }
>;

export interface RunnerModuleLogger {
  info(message: string, details?: Readonly<Record<string, unknown>>): void;
  error(message: string, details?: Readonly<Record<string, unknown>>): void;
}

export interface RunnerModuleStream {
  readonly browserWireVersion?: 2;
  readonly passkeys?: 1;
  readonly loginText?: 1;
  readonly screenDrivers?: 1;
  readonly screenDriverStandby?: 1;
  readonly passwordSignIn?: 2;
  readonly macSessionVersion?: 1;
  /** The Host reads driver-protocol-12 status: remedy codes, desktop session, input seat. */
  readonly computerUseDriver?: 12;
  /** The Host sends `host.deliveries.available` when a chat reply may be claimed. */
  readonly deliveryWake?: 1;
  readonly fence: RunnerAuxiliaryFrameFence;
  /** Present on a browser stream so the relay can verify attach tickets. */
  readonly browserAttachPublicKeys:
    readonly { readonly keyId: string; readonly publicKeyPem: string }[] | undefined;
  send(frame: Buffer | string, binary: boolean): Promise<void>;
}

export interface RunnerModuleConnectionOptions {
  readonly bootId: RunnerBootId;
  readonly descriptor: (identity: RunnerIdentity) => RunnerDescriptor;
  readonly enrollmentToken?: string | undefined;
  readonly headers?: Readonly<Record<string, string>> | undefined;
  readonly hostOrigin: URL;
  readonly hostTransport?: HostTransport | undefined;
  readonly identity: RunnerIdentity;
  readonly identityStore: Pick<FileRunnerIdentityStore, "acceptHostConnection">;
  readonly logger: RunnerModuleLogger;
  readonly maxPayloadBytes?: number;
  readonly module: RunnerAuxiliaryModule;
  readonly mode: RuntimeMode;
  /** Called once the module's own stream is open and fenced. */
  readonly onStream: (stream: RunnerModuleStream) => Promise<void> | void;
  readonly onStreamFrame: (frame: Buffer, isBinary: boolean, signal: AbortSignal) => Promise<void>;
  readonly onStreamClosed?: () => Promise<void> | void;
  readonly readiness: () => RunnerModuleReadinessReport;
}

/**
 * A Runner whose whole job is one module.
 *
 * It still holds a primary connection, because that is where the machine's
 * identity lives: the module stream beside it is authorized by a ticket that
 * primary connection asked for, and dies with it. The browser and messaging
 * runtimes differ only in what travels on the module stream, so everything up
 * to that point lives here once.
 */
export class RunnerModuleConnection {
  readonly #options: RunnerModuleConnectionOptions;
  readonly #hostTransport: HostTransport;
  readonly #primaryFence = new RunnerConnectionFenceLedger();
  readonly #auxiliaryFence = new RunnerAuxiliaryFenceLedger();
  #identity: RunnerIdentity;
  #enrolled: boolean;
  /** How long the module's stream was open in the last connection. */
  #servedMs = 0;

  constructor(options: RunnerModuleConnectionOptions) {
    this.#options = options;
    this.#hostTransport =
      options.hostTransport ??
      createHostTransport({
        hostOrigin: options.hostOrigin,
        mode: options.mode,
      });
    this.#identity = options.identity;
    this.#enrolled = options.identity.lastConnectionGeneration > 0;
  }

  get identity(): RunnerIdentity {
    return this.#identity;
  }

  async run(signal: AbortSignal): Promise<void> {
    let failures = 0;
    while (!signal.aborted) {
      this.#servedMs = 0;
      try {
        await this.#connectOnce(signal);
        failures = 0;
      } catch (error) {
        if (signal.aborted) break;
        // One that served for longer than the longest wait was no failed attempt in a row.
        failures = this.#servedMs > maximumReconnectDelayMs ? 1 : failures + 1;
        this.#options.logger.error("Runner module connection closed", {
          module: this.#options.module,
          reason: error instanceof Error ? error.message : String(error),
        });
      }
      if (signal.aborted) break;
      const backoff = Math.min(maximumReconnectDelayMs, 500 * 2 ** Math.min(failures, 6));
      await delay(backoff, signal).catch(() => undefined);
    }
  }

  async #connectOnce(signal: AbortSignal): Promise<void> {
    const { frames: primaryFrames, socket: primary } = await this.#openSocket(
      "/internal/v1/runners",
      defaultMaxPrimaryPayloadBytes,
      "Runner input queue exceeded",
      signal,
    );
    try {
      const welcome = await this.#authenticate(primary, primaryFrames, signal);
      const ticket = await this.#requestTicket(primary, primaryFrames, signal);
      const { frames: auxiliaryFrames, socket: auxiliary } = await this.#openSocket(
        `/internal/v1/runners/auxiliary/${this.#options.module}`,
        this.#options.maxPayloadBytes ?? defaultMaxAuxiliaryPayloadBytes,
        "module input queue exceeded",
        signal,
      );
      try {
        await this.#openStream(auxiliary, auxiliaryFrames, ticket, signal);
        const openedAt = performance.now();
        try {
          await this.#pump(
            primary,
            primaryFrames,
            auxiliary,
            auxiliaryFrames,
            welcome.heartbeatIntervalMs,
            signal,
          );
        } finally {
          this.#servedMs = performance.now() - openedAt;
        }
      } finally {
        this.#auxiliaryFence.release();
        auxiliaryFrames.dispose();
        await this.#options.onStreamClosed?.();
        if (auxiliary.readyState === WebSocket.OPEN) {
          auxiliary.close(1000, "module stream closed");
        }
      }
    } finally {
      primaryFrames.dispose();
      if (primary.readyState === WebSocket.OPEN) {
        primary.close(1000, "runner connection closed");
      }
    }
  }

  /**
   * Owns `"message"` from the moment the socket exists so frames sent in the
   * same read as the upgrade response or right after a handshake reply (such as
   * `browser.media.uplink` during `onStream`) are buffered rather than dropped.
   */
  async #openSocket(
    path: string,
    maxPayload: number,
    overflowCloseReason: string,
    signal: AbortSignal,
  ): Promise<{
    readonly frames: SocketFrameQueue;
    readonly socket: WebSocket;
  }> {
    if (signal.aborted) {
      throw new Error("Runner connection aborted");
    }
    const socket = this.#hostTransport.webSocket(path, {
      ...(this.#options.headers ? { headers: this.#options.headers } : {}),
      maxPayload,
    });
    const frames = new SocketFrameQueue(socket, {
      closeMessage: "Runner socket closed during the handshake",
      overflowCloseReason,
    });
    try {
      await new Promise<void>((resolve, reject) => {
        const fail = (error: unknown) =>
          reject(error instanceof Error ? error : new Error("Runner socket failed"));
        const abort = () => {
          socket.close();
          fail(new Error("Runner connection aborted"));
        };
        signal.addEventListener("abort", abort, { once: true });
        socket.once("open", () => {
          signal.removeEventListener("abort", abort);
          resolve();
        });
        socket.once("error", (error) => {
          signal.removeEventListener("abort", abort);
          fail(error);
        });
      });
    } catch (error) {
      frames.dispose();
      throw error;
    }
    return { frames, socket };
  }

  async #authenticate(socket: WebSocket, frames: SocketFrameQueue, signal: AbortSignal) {
    const challengeFrame = await frames.next(
      signal,
      handshakeTimeoutMs,
      "Host did not issue a Runner challenge",
      "Runner connection aborted",
    );
    const challenge = HostToRunnerMessageSchema.parse(parseJson(challengeFrame.data));
    if (challenge.type !== "host.challenge") {
      throw new Error("Host did not start the Runner authentication handshake");
    }
    const descriptor = this.#options.descriptor(this.#identity);
    const proof = runnerIdentityProof({
      challenge,
      credential: runnerEnrollmentCredential(this.#options.enrollmentToken),
      descriptor,
      enrolled: this.#enrolled,
      privateKey: this.#identity.privateKey,
      publicKeyPem: this.#identity.publicKeyPem,
    });
    await send(socket, JSON.stringify(proof));
    const welcomeFrame = await frames.next(
      signal,
      handshakeTimeoutMs,
      "Host did not acknowledge the proof",
      "Runner connection aborted",
    );
    const welcome = HostToRunnerMessageSchema.parse(parseJson(welcomeFrame.data));
    if (welcome.type === "host.error") {
      throw new Error(`Host rejected Runner authentication: ${welcome.error.message}`);
    }
    if (welcome.type !== "host.welcome") {
      throw new Error("Host sent an invalid Runner authentication response");
    }
    if (!welcome.allowedModules.includes(this.#options.module)) {
      throw new Error(`This Runner's enrollment does not allow the ${this.#options.module} module`);
    }
    this.#primaryFence.adopt(
      {
        bootId: welcome.bootId,
        connectionGeneration: welcome.connectionGeneration,
        connectionId: welcome.connectionId,
        connectionLeaseId: welcome.connectionLeaseId,
        runnerId: welcome.runnerId,
      },
      welcome.connectionLeaseExpiresAt,
    );
    this.#identity = await this.#options.identityStore.acceptHostConnection({
      connectionGeneration: welcome.connectionGeneration,
      environmentIds: welcome.environmentIds,
      reenrolled: proof.type === "runner.enroll",
      runnerId: welcome.runnerId,
    });
    this.#enrolled = true;
    await send(
      socket,
      JSON.stringify({
        ...this.#primaryFence.fence,
        modules: [this.#options.readiness()],
        type: "runner.modules.report",
      }),
    );
    this.#options.logger.info("Runner connected to Host", {
      module: this.#options.module,
      runnerId: this.#identity.runnerId,
    });
    return welcome;
  }

  async #requestTicket(
    socket: WebSocket,
    frames: SocketFrameQueue,
    signal: AbortSignal,
  ): Promise<string> {
    const requestId = RunnerAuxiliaryRequestIdSchema.parse(`aux:${randomUUID()}`);
    await send(
      socket,
      JSON.stringify({
        ...this.#primaryFence.fence,
        module: this.#options.module,
        requestId,
        type: "runner.auxiliary.ticket-request",
      }),
    );
    for (;;) {
      const next = await frames.next(
        signal,
        handshakeTimeoutMs,
        "Host did not issue an auxiliary ticket",
        "Runner connection aborted",
      );
      const message = HostToRunnerMessageSchema.parse(parseJson(next.data));
      if (message.type === "host.error") {
        throw new Error(`Host refused the auxiliary ticket: ${message.error.message}`);
      }
      if (message.type === "host.challenge") {
        throw new Error("Host repeated the Runner authentication handshake");
      }
      if (!this.#primaryFence.accepts(modulePrimaryMessageFence(message))) {
        throw new Error("Host frame carried a stale connection fence");
      }
      if (message.type === "host.connection.lease-renewed") {
        this.#primaryFence.renew(message.connectionLeaseExpiresAt);
        continue;
      }
      if (message.type !== "host.auxiliary.ticket") {
        throw new Error("Host sent an unexpected message while issuing an auxiliary ticket");
      }
      if (message.requestId !== requestId || message.module !== this.#options.module) {
        throw new Error("Host answered a different auxiliary ticket request");
      }
      if (!this.#primaryFence.accepts(message)) {
        throw new Error("Host auxiliary ticket carried a stale connection fence");
      }
      return message.ticket;
    }
  }

  async #openStream(
    socket: WebSocket,
    frames: SocketFrameQueue,
    ticket: string,
    signal: AbortSignal,
  ): Promise<void> {
    const challengeFrame = await frames.next(
      signal,
      handshakeTimeoutMs,
      "Host did not challenge the stream",
      "Runner connection aborted",
    );
    const proof = answerAuxiliaryChallenge(
      {
        bootId: this.#options.bootId,
        module: this.#options.module,
        privateKey: this.#identity.privateKey,
        runnerId: this.#identity.runnerId,
        ticket,
      },
      parseJson(challengeFrame.data),
    );
    await send(socket, JSON.stringify(proof));
    const welcomeFrame = await frames.next(
      signal,
      handshakeTimeoutMs,
      "Host did not welcome the stream",
      "Runner connection aborted",
    );
    const parsed = parseJson(welcomeFrame.data);
    const rejection = parsed as { readonly type?: unknown; readonly error?: { message?: string } };
    if (rejection.type === "host.auxiliary.rejected") {
      throw new Error(
        `Host refused the ${this.#options.module} stream: ${rejection.error?.message ?? "unknown"}`,
      );
    }
    const welcome = RunnerAuxiliaryWelcomeSchema.parse(parsed);
    const fence = this.#auxiliaryFence.adopt(welcome);
    // A module stream whose lease ran out is closed, not broken: register
    // before `onStream` so expiry during attach tears the stream down instead
    // of draining buffered frames on a dead stream.
    this.#auxiliaryFence.onLeaseExpired((reason) => {
      frames.dispose(reason);
      if (socket.readyState === WebSocket.OPEN) {
        socket.close(4000, "module stream lease expired");
      }
    });
    if (signal.aborted) {
      throw new Error("Runner connection aborted");
    }
    if (this.#auxiliaryFence.expired) {
      if (socket.readyState === WebSocket.OPEN) {
        socket.close(4000, "module stream lease expired");
      }
      throw new Error("The auxiliary stream lease has expired");
    }
    if (frames.ended || socket.readyState !== WebSocket.OPEN) {
      throw frames.ended ?? new Error("Runner module stream closed");
    }
    await this.#options.onStream({
      ...(welcome.screenDrivers === 1 ? { screenDrivers: 1 } : {}),
      ...(welcome.screenDriverStandby === 1 ? { screenDriverStandby: 1 } : {}),
      ...(welcome.browserWireVersion ? { browserWireVersion: welcome.browserWireVersion } : {}),
      ...(welcome.passkeys === 1 ? { passkeys: 1 } : {}),
      ...(welcome.deliveryWake === 1 ? { deliveryWake: 1 } : {}),
      browserAttachPublicKeys: welcome.browserAttachPublicKeys,
      fence,
      send: (frame, binary) => send(socket, frame, binary),
    });
  }

  async #pump(
    primary: WebSocket,
    primaryFrames: SocketFrameQueue,
    auxiliary: WebSocket,
    auxiliaryFrames: SocketFrameQueue,
    heartbeatIntervalMs: number,
    signal: AbortSignal,
  ): Promise<void> {
    const auxiliaryDispatcher = new FencedInboundDispatcher({
      accepts: (fence: RunnerAuxiliaryFrameFence) => this.#auxiliaryFence.accepts(fence),
      fence: (frame: InboundAuxiliaryFrame) => frame.fence,
      handle: async (frame: InboundAuxiliaryFrame, streamSignal) => {
        if (frame.renewal) {
          this.#auxiliaryFence.renew(frame.renewal.streamLeaseExpiresAt);
          return;
        }
        await this.#options.onStreamFrame(frame.frame, false, streamSignal);
      },
    });
    const primaryDispatcher = new FencedInboundDispatcher({
      accepts: (fence: RunnerConnectionFence) => this.#primaryFence.accepts(fence),
      fence: modulePrimaryMessageFence,
      handle: async (message: PostAuthenticationHostMessage) => {
        if (message.type !== "host.connection.lease-renewed") {
          throw new Error("Host sent an unexpected message to a module-only Runner");
        }
        this.#primaryFence.renew(message.connectionLeaseExpiresAt);
      },
    });
    const heartbeat = setInterval(() => {
      void sendHeartbeat(primary, () => ({
        ...this.#primaryFence.fence,
        activeRunIds: [],
        activeTriggerOccurrenceIds: [],
        activeWatchActivationIds: [],
        sentAt: this.#primaryFence.heartbeatTimestamp(),
        type: "runner.heartbeat",
      })).catch(() => primary.close(1011, "heartbeat failed"));
      void sendHeartbeat(auxiliary, () => ({
        ...this.#auxiliaryFence.fence,
        sentAt: this.#auxiliaryFence.heartbeatTimestamp(),
        type: "runner.auxiliary.heartbeat",
      })).catch(() => auxiliary.close(1011, "heartbeat failed"));
    }, heartbeatIntervalMs);
    heartbeat.unref();
    try {
      await new Promise<void>((resolve, reject) => {
        let stopped = false;
        const stop = (error?: Error) => {
          if (stopped) return;
          stopped = true;
          signal.removeEventListener("abort", abort);
          primaryFrames.dispose(error);
          auxiliaryFrames.dispose(error);
          if (error) {
            void auxiliaryDispatcher.abortAndDrain(error);
            void primaryDispatcher.abortAndDrain(error);
            reject(error);
          } else {
            resolve();
          }
        };
        const abort = () => stop(new Error("Runner connection aborted"));
        if (signal.aborted) {
          abort();
          return;
        }
        if (this.#auxiliaryFence.expired) {
          if (auxiliary.readyState === WebSocket.OPEN) {
            auxiliary.close(4000, "module stream lease expired");
          }
          stop(new Error("The auxiliary stream lease has expired"));
          return;
        }
        if (primaryFrames.ended || primary.readyState !== WebSocket.OPEN) {
          stop(primaryFrames.ended ?? new Error("Primary Runner connection closed"));
          return;
        }
        if (auxiliaryFrames.ended || auxiliary.readyState !== WebSocket.OPEN) {
          stop(auxiliaryFrames.ended ?? new Error("Runner module stream closed"));
          return;
        }
        signal.addEventListener("abort", abort, { once: true });
        primary.once("close", () => stop(new Error("Primary Runner connection closed")));
        primary.once("error", (error) => stop(toError(error)));
        auxiliary.once("close", () => stop(new Error("Runner module stream closed")));
        auxiliary.once("error", (error) => stop(toError(error)));
        primaryFrames.drainTo(({ data }) => {
          let parsed: unknown;
          try {
            parsed = parseJson(data);
          } catch {
            stop(new Error("Host sent an invalid Runner protocol frame"));
            return;
          }
          const message = HostToRunnerMessageSchema.safeParse(parsed);
          if (!message.success) {
            stop(new Error("Host sent an invalid Runner protocol frame"));
            return;
          }
          if (message.data.type === "host.error") {
            stop(new Error(`Host protocol error: ${message.data.error.message}`));
            return;
          }
          if (message.data.type === "host.challenge") {
            stop(new Error("Host repeated the Runner authentication handshake"));
            return;
          }
          void primaryDispatcher.dispatch(message.data).catch((error: unknown) => {
            stop(toError(error));
          });
        });
        if (stopped) return;
        auxiliaryFrames.drainTo(({ data, isBinary }) => {
          try {
            const frame = parseInboundAuxiliaryFrame(data, isBinary);
            void auxiliaryDispatcher.dispatch(frame).catch((error: unknown) => {
              const reason = toError(error);
              if (auxiliary.readyState === WebSocket.OPEN) {
                auxiliary.close(1011, reason.message.slice(0, 120));
              }
              stop(reason);
            });
          } catch (error) {
            const reason = toError(error);
            if (auxiliary.readyState === WebSocket.OPEN) {
              auxiliary.close(1008, reason.message.slice(0, 120));
            }
            stop(reason);
          }
        });
      });
    } finally {
      clearInterval(heartbeat);
      this.#auxiliaryFence.release();
      await Promise.all([
        auxiliaryDispatcher.abortAndDrain(new Error("Runner module stream closed")),
        primaryDispatcher.abortAndDrain(new Error("Primary Runner connection closed")),
      ]);
    }
  }
}

function modulePrimaryMessageFence(message: PostAuthenticationHostMessage): RunnerConnectionFence {
  switch (message.type) {
    case "host.apps.sync":
    case "host.app.start":
    case "host.app.connect":
    case "host.app.preview":
    case "host.app.stop":
    case "host.app.cancel":
      return message.fence;
    default:
      return message;
  }
}

function parseJson(frame: Buffer): unknown {
  try {
    return JSON.parse(frame.toString("utf8"));
  } catch (error) {
    throw new Error("Host frame is not valid JSON", { cause: error });
  }
}

function toError(error: unknown): Error {
  return error instanceof Error ? error : new Error("Runner connection failed");
}

/**
 * Sends one heartbeat, building the frame inside the promise.
 *
 * Stamping the fence can fail on its own — an expired lease names a stream the
 * Host has forgotten — and a heartbeat runs on a timer, where a synchronous
 * throw has no caller to catch it and would take the whole process down. Every
 * failure therefore arrives as a rejection the timer's own `.catch` handles,
 * which closes the socket and lets the run loop reconnect.
 */
async function sendHeartbeat(socket: WebSocket, frame: () => object): Promise<void> {
  await send(socket, JSON.stringify(frame()));
}

function send(socket: WebSocket, frame: Buffer | string, binary = false): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (socket.readyState !== WebSocket.OPEN) {
      reject(new Error("Runner socket is closed"));
      return;
    }
    socket.send(frame, { binary }, (error) => (error ? reject(error) : resolve()));
  });
}
