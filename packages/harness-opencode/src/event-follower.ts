import { setTimeout as delay } from "node:timers/promises";
import { Deferred } from "@opensteer/harness";
import {
  OpencodeProtocolError,
  OpencodeTransportError,
  permanentOpencodeFailure,
} from "./failures.js";
import { decodeEvent, opencodeEventTypes, type OpencodeEvent } from "./protocol.js";
import { whileAlive, type RunningOpencodeServer } from "./server.js";
import { openEventStream } from "./sse.js";

const maximumReconnects = 5;
const maximumBufferedEvents = 10_000;
const maximumRememberedEvents = 4_096;
type Decoded = ReturnType<typeof decodeEvent>;

interface FollowerOptions {
  readonly server: RunningOpencodeServer;
  readonly signal: AbortSignal;
  readonly handle: (event: OpencodeEvent) => void;
  readonly reconcile: (signal: AbortSignal) => Promise<void>;
  readonly afterFlush: () => void;
  readonly isRelevant: (sessionId: string) => boolean;
  readonly onSkip?: (type: string, issue: string) => void;
  readonly onFatal: (error: unknown) => void;
}

export class OpencodeEventFollower {
  readonly #ids = new Set<string>();
  readonly #sequences = new Map<string, number>();
  readonly #skipped = new Set<string>();
  readonly #ready = new Deferred<true | { error: unknown }>();
  #recover: (() => void) | undefined;
  readonly done: Promise<void>;

  private readonly options: FollowerOptions;

  constructor(options: FollowerOptions) {
    this.options = options;

    this.done = this.#follow().catch((error: unknown) => {
      this.#ready.resolve({ error });
      if (!options.signal.aborted) options.onFatal(error);
    });
  }

  async ready(): Promise<void> {
    const { server, signal } = this.options;
    const ms = server.transport.headerTimeoutMs ?? 10_000;
    const timeout = AbortSignal.timeout(ms);
    const cancellation = AbortSignal.any([timeout, signal]);
    const result = await whileAlive(cancellation, this.#ready.promise);
    if (result !== true) throw result.error;
  }

  reconcile(): void {
    this.#recover?.();
  }

  async #follow(): Promise<void> {
    const { server, signal } = this.options;
    let failures = 0;
    while (!signal.aborted) {
      const controller = new AbortController();
      const attempt = AbortSignal.any([signal, server.exitSignal, controller.signal]);
      let connected = false;
      let recovering = false;
      let recoverAgain = false;
      let pending: Decoded[] = [];
      let recovery: Promise<void> | undefined;

      const dispatch = (decoded: Decoded) => {
        if (decoded.kind === "skip") {
          const type = decoded.type ?? "(untyped)";
          if (this.#skipped.size < 128 && !this.#skipped.has(type)) {
            this.#skipped.add(type);
            this.options.onSkip?.(type, decoded.issue);
          }
          return;
        }
        if (decoded.kind !== "event") {
          if (this.options.isRelevant(decoded.sessionID)) recover();
          return;
        }
        if (this.#remember(decoded.event)) this.options.handle(decoded.event);
      };

      const recover = () => {
        if (attempt.aborted) return;
        if (recovering) {
          recoverAgain = true;
          return;
        }
        recovering = true;
        // Begin after the parser returns so that the rest of this chunk joins the queue.
        recovery = Promise.resolve()
          .then(async () => {
            do {
              recoverAgain = false;
              const timeout = AbortSignal.timeout(server.transport.reconcileTimeoutMs ?? 15_000);
              const reconcileSignal = AbortSignal.any([attempt, timeout]);
              await whileAlive(reconcileSignal, this.options.reconcile(reconcileSignal));
              attempt.throwIfAborted();
              const replay = pending;
              pending = [];
              for (const decoded of replay) dispatch(decoded);
            } while (recoverAgain);
            this.options.afterFlush();
            if (connected) {
              failures = 0;
              this.#ready.resolve(true);
            }
          })
          .catch((error: unknown) => {
            controller.abort(error);
          })
          .finally(() => {
            recovering = false;
          });
      };
      this.#recover = recover;
      try {
        await whileAlive(
          server.exitSignal,
          openEventStream({
            baseUrl: server.baseUrl,
            password: server.password,
            signal: attempt,
            types: opencodeEventTypes,
            headerTimeoutMs: server.transport.headerTimeoutMs,
            silenceTimeoutMs: server.transport.silenceTimeoutMs,
            maxLineBytes: server.transport.maxEventLineBytes,
            onLine: (raw) => {
              if (attempt.aborted) return;
              const decoded = decodeEvent(raw);
              if (decoded.kind === "event" && decoded.event.type === "server.connected") {
                connected = true;
                recover();
                return;
              }
              if (!connected && decoded.kind !== "skip") {
                throw new OpencodeProtocolError(
                  "OpenCode sent execution events before server.connected",
                );
              }
              if (recovering) {
                if (pending.length >= maximumBufferedEvents) {
                  controller.abort(
                    new OpencodeTransportError(
                      "OpenCode reconnect buffer filled during reconciliation",
                    ),
                  );
                } else pending.push(decoded);
              } else {
                dispatch(decoded);
                if (!recovering) this.options.afterFlush();
              }
            },
          }),
        );
      } catch (error) {
        controller.abort(error);
        await whileAlive(server.exitSignal, recovery ?? Promise.resolve());
        if (signal.aborted) return;
        server.exitSignal.throwIfAborted();
        if (permanentOpencodeFailure(error)) throw error;
        failures += 1;
        if (failures > maximumReconnects) {
          throw new OpencodeTransportError(
            `OpenCode event stream failed ${failures} consecutive times`,
            { cause: error },
          );
        }
        const backoff = Math.min(
          (server.transport.reconnectBaseDelayMs ?? 2_000) * 2 ** (failures - 1),
          30_000,
        );
        await whileAlive(
          server.exitSignal,
          delay(backoff, undefined, { signal: AbortSignal.any([signal, server.exitSignal]) }),
        );
      } finally {
        this.#recover = undefined;
      }
    }
  }

  #remember(event: OpencodeEvent): boolean {
    if (event.id && this.#ids.delete(event.id)) {
      this.#ids.add(event.id);
      return false;
    }
    const durable = event.durable;
    if (durable && durable.seq <= (this.#sequences.get(durable.aggregateID) ?? -1)) return false;
    if (event.id) {
      this.#ids.add(event.id);
      if (this.#ids.size > maximumRememberedEvents)
        this.#ids.delete(this.#ids.values().next().value!);
    }
    if (durable) {
      this.#sequences.delete(durable.aggregateID);
      this.#sequences.set(durable.aggregateID, durable.seq);
      if (this.#sequences.size > maximumRememberedEvents)
        this.#sequences.delete(this.#sequences.keys().next().value!);
    }
    return true;
  }
}
