import { Deferred, type ProviderProtocolLogger } from "@opensteer/harness";
import { setTimeout as delay } from "node:timers/promises";
import { OpencodeTransportError, permanentOpencodeFailure } from "./failures.js";
import { decodeEvent, type OpencodeEvent } from "./protocol.js";
import { whileAlive, type RunningOpencodeServer } from "./server.js";
import { openEventStream } from "./sse.js";

const maximumReconnects = 5;
const defaultMaxServerCrashRetries = 4;
const maximumBufferedEvents = 10_000;
const maximumRememberedEvents = 4_096;
type Decoded = ReturnType<typeof decodeEvent>;

export interface OpencodeReconcileContext {
  readonly serverRestarted: boolean;
  readonly serverExitCause?: unknown;
}

export interface FollowerOptions {
  readonly server: RunningOpencodeServer;
  /**
   * Invoked when the underlying OpenCode server exits unexpectedly. Returns a
   * replacement server; the follower retries up to `maxServerCrashRetries`
   * (default 4) with 2s–30s exponential backoff, re-subscribes to SSE, and
   * reconciles session history.
   */
  readonly recoverServer?: (signal: AbortSignal, cause: unknown) => Promise<RunningOpencodeServer>;
  readonly signal: AbortSignal;
  readonly handle: (event: OpencodeEvent) => void;
  readonly onBeforeReplay?: (events: readonly OpencodeEvent[]) => void;
  readonly reconcile: (signal: AbortSignal, context: OpencodeReconcileContext) => Promise<void>;
  readonly afterFlush: () => void;
  readonly isRelevant: (sessionId: string) => boolean;
  readonly onSkip?: (type: string, issue: string) => void;
  readonly onPreConnected?: (type: string) => void;
  readonly protocolLogger?: ProviderProtocolLogger;
  readonly onFatal: (error: unknown) => void;
}

export class OpencodeEventFollower {
  readonly #ids = new Set<string>();
  readonly #sequences = new Map<string, number>();
  readonly #skipped = new Set<string>();
  readonly #ready = new Deferred<true | { error: unknown }>();
  #server: RunningOpencodeServer;
  #recover: (() => void) | undefined;
  readonly done: Promise<void>;

  private readonly options: FollowerOptions;

  constructor(options: FollowerOptions) {
    this.options = options;
    this.#server = options.server;

    this.done = this.#follow().catch((error: unknown) => {
      this.#ready.resolve({ error });
      if (!options.signal.aborted) options.onFatal(error);
    });
  }

  async ready(): Promise<void> {
    const { transport } = this.#server;
    const headerMs = transport.headerTimeoutMs ?? 10_000;
    const reconcileMs = transport.reconcileTimeoutMs ?? 15_000;
    const ms = transport.readyTimeoutMs ?? Math.max(20_000, headerMs + reconcileMs);
    const timeout = AbortSignal.timeout(ms);
    const cancellation = AbortSignal.any([timeout, this.options.signal]);
    const result = await whileAlive(cancellation, this.#ready.promise);
    if (result !== true) throw result.error;
  }

  reconcile(): void {
    this.#recover?.();
  }

  async #follow(): Promise<void> {
    const { signal } = this.options;
    let streamFailures = 0;
    let crashRetries = 0;
    let nextReconcileContext: OpencodeReconcileContext = { serverRestarted: false };

    const recoverFromCrash = async (
      crashedServer: RunningOpencodeServer,
      exitCause: unknown,
    ): Promise<RunningOpencodeServer> => {
      if (!this.options.recoverServer) throw exitCause;
      const maxCrashRetries =
        crashedServer.transport.maxServerCrashRetries ?? defaultMaxServerCrashRetries;
      let lastError: unknown = exitCause;
      while (crashRetries < maxCrashRetries && !signal.aborted) {
        crashRetries += 1;
        const backoff = Math.min(
          (crashedServer.transport.reconnectBaseDelayMs ?? 2_000) * 2 ** (crashRetries - 1),
          30_000,
        );
        this.options.protocolLogger?.logMeta("server.crash_recovery.scheduled", {
          attempt: crashRetries,
          maxAttempts: maxCrashRetries,
          backoffMs: backoff,
        });
        await delay(backoff, undefined, { signal });
        try {
          const replacement = await this.options.recoverServer(signal, exitCause);
          this.options.protocolLogger?.logMeta("server.crash_recovery.restarted", {
            attempt: crashRetries,
            version: replacement.version,
          });
          return replacement;
        } catch (recoverError) {
          lastError = recoverError;
          if (signal.aborted || permanentOpencodeFailure(recoverError)) throw recoverError;
          this.options.protocolLogger?.logMeta("server.crash_recovery.failed", {
            attempt: crashRetries,
            error: recoverError,
          });
        }
      }
      throw lastError;
    };

    while (!signal.aborted) {
      if (this.#server.exitSignal.aborted) {
        const exitCause = this.#server.exitSignal.reason;
        const replacement = await recoverFromCrash(this.#server, exitCause);
        if (signal.aborted) return;
        this.#server = replacement;
        this.#ids.clear();
        this.#sequences.clear();
        streamFailures = 0;
        nextReconcileContext = { serverRestarted: true, serverExitCause: exitCause };
        continue;
      }

      const server = this.#server;
      const controller = new AbortController();
      const attempt = AbortSignal.any([signal, server.exitSignal, controller.signal]);
      let connected = false;
      let recovering = false;
      let recoverAgain = false;
      let pending: Decoded[] = [];
      let recovery: Promise<void> | undefined;
      let reconcileContext = nextReconcileContext;
      nextReconcileContext = { serverRestarted: false };

      const pushPending = (decoded: Decoded) => {
        if (pending.length >= maximumBufferedEvents) {
          controller.abort(
            new OpencodeTransportError("OpenCode reconnect buffer filled during reconciliation"),
          );
          return;
        }
        pending.push(decoded);
      };

      const dispatch = (decoded: Decoded) => {
        if (decoded.kind === "skip") {
          const type = decoded.type ?? "(untyped)";
          if (this.#skipped.size < 128 && !this.#skipped.has(type)) {
            this.#skipped.add(type);
            this.options.protocolLogger?.logMeta("event.skipped", { type, issue: decoded.issue });
            this.options.onSkip?.(type, decoded.issue);
          }
          return;
        }
        if (decoded.kind !== "event") {
          this.options.protocolLogger?.logMeta("event.unreadable_execution", {
            kind: decoded.kind,
            type: decoded.type,
            sessionId: decoded.sessionID,
          });
          if (this.options.isRelevant(decoded.sessionID)) recover();
          return;
        }
        if (this.#remember(decoded.event)) {
          if (
            decoded.event.type !== "session.text.delta" &&
            decoded.event.type !== "session.reasoning.delta"
          ) {
            this.options.protocolLogger?.logIncoming(decoded.event.type, decoded.event.data);
          }
          this.options.handle(decoded.event);
        }
      };

      const runRecovery = async () => {
        try {
          while (!attempt.aborted) {
            recoverAgain = false;
            const timeout = AbortSignal.timeout(server.transport.reconcileTimeoutMs ?? 15_000);
            const reconcileSignal = AbortSignal.any([attempt, timeout]);
            const context = reconcileContext;
            reconcileContext = { serverRestarted: false };
            await whileAlive(reconcileSignal, this.options.reconcile(reconcileSignal, context));
            attempt.throwIfAborted();
            while (pending.length > 0 && !recoverAgain && !attempt.aborted) {
              const replay = pending;
              pending = [];
              const replayEvents: OpencodeEvent[] = [];
              for (const item of replay) {
                if (item.kind === "event") replayEvents.push(item.event);
              }
              if (replayEvents.length > 0) this.options.onBeforeReplay?.(replayEvents);
              for (const decoded of replay) {
                if (attempt.aborted) break;
                dispatch(decoded);
              }
            }
            if (recoverAgain) continue;
            this.options.afterFlush();
            if (connected) {
              streamFailures = 0;
              crashRetries = 0;
              this.#ready.resolve(true);
            }
            // Release `recovering` synchronously only after confirming neither
            // `afterFlush()` nor buffered arrivals queued more work.
            if (!recoverAgain && pending.length === 0) {
              recovering = false;
              return;
            }
          }
          recovering = false;
        } catch (error) {
          recovering = false;
          controller.abort(error);
        }
      };

      const recover = () => {
        if (attempt.aborted) return;
        if (recovering) {
          recoverAgain = true;
          return;
        }
        recovering = true;
        // Begin after the parser returns so that the rest of this chunk joins the queue.
        recovery = Promise.resolve().then(runRecovery);
      };

      this.#recover = recover;
      try {
        await whileAlive(
          server.exitSignal,
          openEventStream({
            baseUrl: server.baseUrl,
            password: server.password,
            secrets: server.secrets,
            signal: attempt,
            // Subscribe without `?types=` so compaction, tool progress, and future
            // events flow without artificial stream silence.
            headerTimeoutMs: server.transport.headerTimeoutMs,
            silenceTimeoutMs: server.transport.silenceTimeoutMs,
            maxLineBytes: server.transport.maxEventLineBytes,
            onLine: (raw) => {
              if (attempt.aborted) return;
              const decoded = decodeEvent(raw);
              if (decoded.kind === "event" && decoded.event.type === "server.connected") {
                if (!connected) {
                  connected = true;
                  recover();
                }
                return;
              }
              if (!connected) {
                const type =
                  decoded.kind === "event"
                    ? decoded.event.type
                    : decoded.kind === "skip"
                      ? (decoded.type ?? "(untyped)")
                      : decoded.type;
                this.options.protocolLogger?.logMeta("event.before_connected", { type });
                this.options.onPreConnected?.(type);
                if (decoded.kind !== "skip") {
                  connected = true;
                  pushPending(decoded);
                  recover();
                }
                return;
              }
              if (recovering) {
                pushPending(decoded);
              } else {
                dispatch(decoded);
                if (!recovering) this.options.afterFlush();
              }
            },
          }),
        );
      } catch (error) {
        controller.abort(error);
        await whileAlive(signal, recovery ?? Promise.resolve()).catch(() => undefined);
        if (signal.aborted) return;

        if (server.exitSignal.aborted) {
          const exitCause = server.exitSignal.reason ?? error;
          const replacement = await recoverFromCrash(server, exitCause);
          if (signal.aborted) return;
          this.#server = replacement;
          this.#ids.clear();
          this.#sequences.clear();
          streamFailures = 0;
          nextReconcileContext = { serverRestarted: true, serverExitCause: exitCause };
          continue;
        }

        if (permanentOpencodeFailure(error)) throw error;
        streamFailures += 1;
        if (streamFailures > maximumReconnects) {
          throw new OpencodeTransportError(
            `OpenCode event stream failed ${streamFailures} consecutive times`,
            { cause: error },
          );
        }
        const backoff = Math.min(
          (server.transport.reconnectBaseDelayMs ?? 2_000) * 2 ** (streamFailures - 1),
          30_000,
        );
        this.options.protocolLogger?.logMeta("event.stream_reconnect", {
          attempt: streamFailures,
          backoffMs: backoff,
        });
        try {
          await whileAlive(
            server.exitSignal,
            delay(backoff, undefined, { signal: AbortSignal.any([signal, server.exitSignal]) }),
          );
        } catch (waitError) {
          if (signal.aborted) return;
          if (!server.exitSignal.aborted) throw waitError;
          // Loop top immediately enters server crash recovery.
        }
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
