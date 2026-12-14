import { createConnection, type Socket } from "node:net";
import {
  DriverErrorSchema,
  DriverEventSchema,
  DriverResponseSchema,
  computerUseDriverMaxFrameBytes,
  computerUseDriverProtocolVersion,
  computerUseMaxTimeoutMs,
  driverErrorCode,
  driverParams,
  driverResults,
  driverSpeaksThisProtocol,
  encodeDriverFrame,
  type DriverEvent,
  type DriverHelloResult,
  type DriverMethod,
  type PermissionRemedy,
} from "@opensteer/protocol";
import { LengthPrefixedJsonReader } from "@opensteer/shared/lengthPrefixedJson";
import type { z } from "zod";
import { ComputerUseHelperFailure } from "../helper-client.js";

/** How much past a request's own deadline this side waits for the answer a driver owes. */
const driverAnswerGraceMs = 1_500;
const defaultDriverDeadlineMs = 30_000;

/** A refusal a v12 driver gave, with the structured remedy it named. */
export class ComputerUseDriverFailure extends ComputerUseHelperFailure {
  readonly remedy: PermissionRemedy | undefined;

  constructor(
    code: ConstructorParameters<typeof ComputerUseHelperFailure>[0],
    message: string,
    remedy?: PermissionRemedy,
  ) {
    super(code, message);
    this.name = "ComputerUseDriverFailure";
    this.remedy = remedy;
  }
}

export type DriverResult<Method extends DriverMethod> = z.infer<(typeof driverResults)[Method]>;

export interface ComputerUseDriverClientOptions {
  /** The named pipe or Unix socket the driver listens on. */
  readonly endpoint: string;
  readonly clientVersion: string;
  /** Opens the endpoint; replaced in tests. */
  readonly connect?: (endpoint: string) => Socket;
  readonly now?: () => number;
}

interface Pending {
  readonly method: DriverMethod;
  /** Whether this request, once written, may have changed something on the computer. */
  readonly mayHaveEffect: boolean;
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: unknown) => void;
  /** Clears the timer and removes the abort listener; every terminal path runs it once. */
  readonly settle: () => void;
  /** Runs synchronously when this request's response or error frame is read. */
  readonly onWireSettled?: (() => void) | undefined;
}

export interface DriverRequestOptions {
  readonly deadline?: number | undefined;
  readonly signal?: AbortSignal | undefined;
  /**
   * Read in the same turn as the frame's write: false (or a throw) means it is never written,
   * and the request fails as stopped by the person.
   */
  readonly admitted?: (() => boolean) | undefined;
  /**
   * Runs synchronously when a valid response or error frame for this request is read, before
   * the request promise settles.
   */
  readonly onWireSettled?: (() => void) | undefined;
}

/**
 * A client of a Windows or Linux computer-use driver, speaking protocol 12:
 * 4-byte big-endian length-prefixed JSON, at most 4 MiB a frame, one
 * connection, requests answered by id and events in between.
 *
 * The driver is the person's own process in their own session; the endpoint
 * is per user (a named pipe whose DACL names them, or a socket in their
 * runtime directory), so connecting is the authentication. Its hello must
 * speak exactly protocol 12, or nothing else is sent.
 */
export class ComputerUseDriverClient {
  readonly #options: ComputerUseDriverClientOptions;
  readonly #now: () => number;
  readonly #pending = new Map<number, Pending>();
  readonly #events = new Set<(event: DriverEvent) => void>();
  readonly #disconnects = new Set<() => void>();
  #socket: Socket | undefined;
  #connecting: Promise<DriverHelloResult> | undefined;
  #hello: DriverHelloResult | undefined;
  #nextId = 1;
  #closed = false;

  constructor(options: ComputerUseDriverClientOptions) {
    this.#options = options;
    this.#now = options.now ?? (() => Date.now());
  }

  get connected(): boolean {
    return this.#socket !== undefined && this.#hello !== undefined;
  }

  /** What the driver said in its hello, once it has. */
  get hello(): DriverHelloResult | undefined {
    return this.#hello;
  }

  onEvent(listener: (event: DriverEvent) => void): () => void {
    this.#events.add(listener);
    return () => this.#events.delete(listener);
  }

  onDisconnect(listener: () => void): () => void {
    this.#disconnects.add(listener);
    return () => this.#disconnects.delete(listener);
  }

  /** Connects and says hello once; every caller shares the one handshake. */
  async handshake(
    deadline: number = this.#now() + defaultDriverDeadlineMs,
  ): Promise<DriverHelloResult> {
    if (this.#closed)
      throw new ComputerUseHelperFailure("failed", "Computer use is shutting down.");
    if (this.#hello && this.#socket) return this.#hello;
    this.#connecting ??= this.#establish(deadline).finally(() => {
      this.#connecting = undefined;
    });
    return await this.#connecting;
  }

  async request<Method extends Exclude<DriverMethod, "hello">>(
    method: Method,
    params: unknown,
    options: DriverRequestOptions = {},
  ): Promise<DriverResult<Method>> {
    const deadline = options.deadline ?? this.#now() + defaultDriverDeadlineMs;
    await this.handshake(deadline);
    return (await this.#send(method, params, deadline, options)) as DriverResult<Method>;
  }

  async close(): Promise<void> {
    this.#closed = true;
    this.#drop("Computer use is shutting down.");
  }

  async #establish(deadline: number): Promise<DriverHelloResult> {
    const socket = await this.#open(deadline);
    // Closed while it was connecting: this socket is nobody's, and is never adopted.
    if (this.#closed) {
      socket.destroy();
      throw new ComputerUseHelperFailure("failed", "Computer use is shutting down.");
    }
    this.#socket = socket;
    const reader = new LengthPrefixedJsonReader(computerUseDriverMaxFrameBytes);
    socket.on("data", (chunk: Buffer) => {
      let frames: unknown[];
      try {
        frames = reader.push(chunk);
      } catch {
        this.#drop("The computer use driver sent an unreadable frame.");
        return;
      }
      for (const frame of frames) this.#receive(frame);
    });
    socket.once("close", () => {
      if (this.#socket === socket) this.#drop(disconnectedSentence);
    });
    socket.on("error", () => undefined);
    let hello: DriverHelloResult;
    try {
      hello = (await this.#send(
        "hello",
        {
          protocolVersion: computerUseDriverProtocolVersion,
          minProtocolVersion: computerUseDriverProtocolVersion,
          clientVersion: this.#options.clientVersion,
          // This app relays a bitrate-capped stream from the media pipe when the driver offers one.
          videoProfile: 1,
        },
        deadline,
      )) as DriverHelloResult;
    } catch (error) {
      // A hello that failed — timed out, refused, cut off — leaves no half-open socket behind:
      // the next handshake opens a fresh one rather than leaking this one beside it.
      if (this.#socket === socket) this.#drop(disconnectedSentence);
      else socket.destroy();
      throw error;
    }
    // Replaced while the hello was in flight (a close, a newer connection): never adopted.
    if (this.#socket !== socket) {
      socket.destroy();
      throw new ComputerUseHelperFailure("failed", "The computer use driver disconnected.");
    }
    if (!driverSpeaksThisProtocol(hello)) {
      this.#drop(disconnectedSentence);
      throw new ComputerUseHelperFailure(
        "incompatible-version",
        hello.protocolVersion < computerUseDriverProtocolVersion
          ? "Update the Opensteer computer use driver on this computer."
          : "Update Opensteer to use Computer use.",
      );
    }
    this.#hello = hello;
    return hello;
  }

  async #open(deadline: number): Promise<Socket> {
    const connect = this.#options.connect ?? ((endpoint: string) => createConnection(endpoint));
    const socket = connect(this.#options.endpoint);
    return await new Promise<Socket>((resolve, reject) => {
      const done = () => {
        clearTimeout(timer);
        socket.off("connect", connected);
        socket.off("error", failed);
      };
      const connected = () => {
        done();
        resolve(socket);
      };
      const failed = (error: Error) => {
        done();
        // A socket that never connected is closed here, never left for the next attempt.
        socket.destroy();
        reject(
          new ComputerUseHelperFailure(
            "unsupported",
            "The Opensteer computer use driver is not running on this computer.",
            { cause: error },
          ),
        );
      };
      const timer = setTimeout(
        () => {
          done();
          socket.destroy();
          reject(new ComputerUseHelperFailure("failed", "The computer use driver did not answer."));
        },
        Math.max(1, deadline - this.#now()),
      );
      socket.once("connect", connected);
      socket.once("error", failed);
    });
  }

  async #send(
    method: DriverMethod,
    params: unknown,
    deadline: number,
    options: DriverRequestOptions = {},
  ): Promise<unknown> {
    const { signal } = options;
    const socket = this.#socket;
    if (!socket)
      throw new ComputerUseHelperFailure("failed", "The computer use driver disconnected.");
    if (signal?.aborted)
      throw new ComputerUseHelperFailure("failed", "The computer use request was cancelled.");
    const parsed = driverParams[method].safeParse(params);
    if (!parsed.success)
      throw new ComputerUseHelperFailure("failed", "This computer use request could not be read.");
    const remaining = deadline - this.#now();
    if (remaining <= 0)
      throw new ComputerUseHelperFailure(
        "failed",
        "Computer use ran out of time. Nothing was performed.",
      );
    const id = this.#nextId++;
    let frame: Uint8Array;
    try {
      frame = encodeDriverFrame({
        id,
        timeoutMs: Math.min(computerUseMaxTimeoutMs, Math.max(1, Math.ceil(remaining))),
        method,
        params: parsed.data,
      });
    } catch {
      throw new ComputerUseHelperFailure("failed", "That computer use request is too large.");
    }
    return await new Promise<unknown>((resolve, reject) => {
      // Read in the same turn as the write below: a request the person stopped is never written.
      try {
        if (options.admitted && !options.admitted()) {
          reject(
            new ComputerUseHelperFailure(
              "stopped-by-user",
              "Agents were stopped on this computer from Opensteer.",
            ),
          );
          return;
        }
      } catch (error) {
        reject(error);
        return;
      }
      let settled = false;
      const settle = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
      };
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        settle();
        reject(
          new ComputerUseHelperFailure(
            "outcome-unknown",
            "The computer use driver did not answer in time; this may already have happened.",
          ),
        );
      }, remaining + driverAnswerGraceMs);
      const abort = () => {
        if (!this.#pending.has(id)) return;
        this.#pending.delete(id);
        settle();
        reject(
          new ComputerUseHelperFailure(
            "outcome-unknown",
            "The computer use request was cancelled.",
          ),
        );
      };
      this.#pending.set(id, {
        method,
        mayHaveEffect: driverRequestMayHaveEffect(method, parsed.data),
        resolve,
        reject,
        settle,
        ...(options.onWireSettled ? { onWireSettled: options.onWireSettled } : {}),
      });
      signal?.addEventListener("abort", abort, { once: true });
      try {
        socket.write(frame);
      } catch (error) {
        // A socket that cannot take a frame has failed as a transport.
        this.#pending.delete(id);
        settle();
        reject(
          new ComputerUseHelperFailure("failed", "The computer use driver disconnected.", {
            cause: error,
          }),
        );
        this.#drop(disconnectedSentence);
      }
    });
  }

  #receive(frame: unknown): void {
    if (typeof frame !== "object" || frame === null) return;
    if ("event" in frame) {
      const event = DriverEventSchema.safeParse(frame);
      if (event.success) for (const listener of this.#events) listener(event.data);
      return;
    }
    const failure = DriverErrorSchema.safeParse(frame);
    if (failure.success) {
      const pending = this.#take(failure.data.id);
      pending?.onWireSettled?.();
      pending?.reject(
        new ComputerUseDriverFailure(
          driverErrorCode(failure.data.error),
          failure.data.error.message,
          failure.data.error.remedy,
        ),
      );
      return;
    }
    const response = DriverResponseSchema.safeParse(frame);
    if (!response.success) return;
    const pending = this.#take(response.data.id);
    if (!pending) return;
    pending.onWireSettled?.();
    const result = driverResults[pending.method].safeParse(response.data.result);
    if (result.success) pending.resolve(result.data);
    else
      pending.reject(
        new ComputerUseHelperFailure(
          "outcome-unknown",
          "The computer use driver answered with something this app cannot read.",
        ),
      );
  }

  #take(id: number): Pending | undefined {
    const pending = this.#pending.get(id);
    if (!pending) return undefined;
    this.#pending.delete(id);
    pending.settle();
    return pending;
  }

  /**
   * Ends the connection and every request on it. Each pending request's frame was already
   * written, so the driver may have read it: one that may have an effect — an act, a bind that
   * may launch, a seat take or release, a prompt, a stream started or stopped, an exit — is
   * `outcome-unknown`, because it may already have happened and a retry could do it twice. A
   * read-only one is `failed`: nothing happened, and it can simply be asked again.
   */
  #drop(sentence: string): void {
    const socket = this.#socket;
    this.#socket = undefined;
    this.#hello = undefined;
    socket?.destroy();
    for (const [id, pending] of this.#pending) {
      this.#pending.delete(id);
      pending.settle();
      pending.reject(
        pending.mayHaveEffect
          ? new ComputerUseHelperFailure(
              "outcome-unknown",
              `${sentence.replace(/\.$/u, "")}; this may already have happened.`,
            )
          : new ComputerUseHelperFailure("failed", sentence),
      );
    }
    if (socket) for (const listener of this.#disconnects) listener();
  }
}

const disconnectedSentence = "The computer use driver disconnected.";

/**
 * The driver methods that only read: answering them changes nothing on the computer, so one
 * whose answer was lost is asked again rather than reported as possibly done. Every other
 * method may have an effect once written.
 */
const readOnlyDriverMethods: ReadonlySet<DriverMethod> = new Set<DriverMethod>([
  "hello",
  "permissions.get",
  "apps.installed",
  "app.resolve",
  "window.resolve",
  "view.windows",
  "session.observe",
  "display.resolve",
  "seat.state",
]);

/** Whether a written driver request may have changed something on the computer. */
export function driverRequestMayHaveEffect(method: DriverMethod, params: unknown): boolean {
  if (readOnlyDriverMethods.has(method)) return false;
  // A bind that may only find a window the app already has launches nothing.
  if (
    method === "session.bind" &&
    typeof params === "object" &&
    params !== null &&
    "noLaunch" in params &&
    params.noLaunch === true
  )
    return false;
  return true;
}
