import { OpensteerError } from "@opensteer/core";
import {
  Deferred,
  meetsMinimumVersion,
  type HarnessLog,
  type HarnessProcessLaunchWrapper,
  type HarnessWorkerSignInFailure,
  type ProviderProtocolLogger,
} from "@opensteer/harness";
import { isRecord } from "@opensteer/shared/isRecord";
import { withTimeout } from "@opensteer/shared/withTimeout";
import type { CodexLaunch } from "./codex-driver.js";
import { MINIMUM_CODEX_CLI_VERSION } from "./config.js";
import { CodexStdioClient, type CodexProtocolFrame, type CodexTransport } from "./process.js";
import { CodexHostSignInError, codexHostSignInFailures } from "./worker-sign-in.js";
import {
  optionalString,
  protocolError,
  requestKey,
  requireObject,
  requireString,
  type CodexMethodMessage,
  type JsonObject,
} from "./protocol.js";

/**
 * Codex re-sends the whole turn's diff on every file change, so one line grows
 * with everything a turn writes. Opensteer reads file changes item by item.
 */
const codexOptedOutNotifications = ["turn/diff/updated"] as const;

/** Frames of a conversation nothing has claimed yet: a subagent or one still opening. */
const heldFramesMaxBytes = 8 * 1_024 * 1_024;
const heldFramesMaxAgeMs = 60_000;

/** How deep a chain of subagents nothing has named yet is traced to its Run. */
const parentDiscoveryMaxDepth = 8;
const parentDiscoveryTimeoutMs = 2_000;

/** Every capability a process's sessions held, kept out of its stderr for its whole life. */
const redactionsMax = 4_096;

/** Upper bound on remembered outbound RPC ids for per-session protocol log routing. */
const rpcLogOwnersMax = 1_024;

/** How long an account's process waits for its next session once its last has ended. */
const codexAppServerIdleMs = 5 * 60_000;

export interface CodexRateLimitWindowSnapshot {
  readonly resetsAt?: number | null | undefined;
  readonly usedPercent: number;
  readonly windowDurationMins?: number | null | undefined;
}

export interface CodexIndividualLimitSnapshot {
  readonly remainingPercent: number;
  readonly resetsAt?: number | null | undefined;
}

export interface CodexRateLimitsSnapshot {
  readonly limitId?: string | null | undefined;
  readonly planType?: string | null | undefined;
  readonly rateLimitReachedType?: string | null | undefined;
  readonly spendControlReached?: boolean | null | undefined;
  readonly primary?: CodexRateLimitWindowSnapshot | null | undefined;
  readonly secondary?: CodexRateLimitWindowSnapshot | null | undefined;
  readonly individualLimit?: CodexIndividualLimitSnapshot | null | undefined;
}

export interface CodexThreadCloseWatcher {
  wait(timeoutMs: number, signal?: AbortSignal): Promise<boolean>;
  dispose(): void;
}

/** One session's hold on a shared app-server, and where its conversations' frames go. */
export interface CodexThreadOwner {
  /** A notification or server request on a conversation this owner claimed. Never throws. */
  receive(message: CodexMethodMessage): void;
  /**
   * The process is gone or retired: nothing it owed will arrive. `interrupted`
   * when a stop ended it; `engineRetired` when another session's stop forced
   * this shared server to retire, cutting this owner's Run short.
   */
  serverFailed(
    error: OpensteerError,
    options?: { readonly interrupted?: boolean; readonly engineRetired?: boolean },
  ): void;
  /**
   * Codex did not answer a request about one of this owner's conversations in
   * time. Whether it acted on it is unknown, so the owner cannot go on.
   */
  requestTimedOut(error: OpensteerError): void;
  /** True once a stop is under way for this owner. */
  readonly stopping?: boolean;
  /** Optional per-session rotating protocol event logger. */
  readonly protocolLogger?: ProviderProtocolLogger | undefined;
}

export interface CodexAppServerOptions {
  readonly onStartupStep?: (step: string) => void;
  readonly appServerArgs: readonly string[];
  readonly transport: CodexTransport;
  readonly cwd: string;
  readonly environment: Readonly<Record<string, string>>;
  readonly launch: CodexLaunch;
  readonly log?: HarnessLog;
  /** Called once, when the process can serve nothing more. */
  readonly onEnded?: (server: CodexAppServer) => void;
  /**
   * Answers a server request about the account rather than a conversation,
   * or returns undefined to refuse it. Its failure is reported to Codex
   * without its text.
   */
  readonly onAccountRequest?: (method: string, params: unknown) => Promise<unknown> | undefined;
  /** Present when the process serves only one session and ends with it. */
  readonly dedicated?: true;
  /** Ends a dedicated process, starting or not, with its session's lifetime. */
  readonly signal?: AbortSignal;
  readonly wrapProcessLaunch?: HarnessProcessLaunchWrapper;
}

interface HeldFrames {
  bytes: number;
  readonly firstAt: number;
  readonly frames: CodexMethodMessage[];
  expiry?: NodeJS.Timeout;
}

/**
 * One `codex app-server` and the conversations it carries. A shared one serves
 * every session of an account: what belongs to a Run travels
 * with its conversation, never on the process. Frames go to the session that
 * claimed their conversation, a subagent's to the session of the conversation
 * that spawned it; one session's error ends only that session. Holding for an
 * unclaimed conversation is scoped strictly to that `threadId`, never pausing
 * notification routing for other active sessions. A failure of the process
 * itself ends every session on it, and the account's next session starts a
 * replacement.
 */
export class CodexAppServer {
  readonly client: CodexStdioClient;
  readonly dedicated: boolean;
  backgroundTerminalsListSupported = true;
  readonly #after: { readonly message: CodexMethodMessage; readonly owner: CodexThreadOwner }[] =
    [];
  readonly #attached = new Set<CodexThreadOwner>();
  /** Its stderr tail outlives a session, so what a session held is redacted for the process's life. */
  readonly #redactions = new Set<string>();
  /** Active `thread/unsubscribe` calls still awaiting `thread/closed`, keyed by threadId. */
  readonly #unloadWaiters = new Map<string, Deferred<void>>();
  /** Passive observers waiting for `thread/closed` (e.g., `thread/resume` `is closing` retries). */
  readonly #closeListeners = new Map<string, Set<Deferred<void>>>();
  /** Conversations whose spawning conversation is being asked of Codex. */
  readonly #discovering = new Map<string, Promise<void>>();
  readonly #held = new Map<string, HeldFrames>();
  readonly #rpcLogOwners = new Map<string, CodexThreadOwner>();
  readonly #lifetime: AbortController;
  readonly #log: HarnessLog | undefined;
  readonly #onEnded: CodexAppServerOptions["onEnded"];
  readonly #onAccountRequest: CodexAppServerOptions["onAccountRequest"];
  readonly #owners = new Map<string, CodexThreadOwner>();
  #closePromise: Promise<void> | undefined;
  #dispatching = false;
  #ended = false;
  #failure: OpensteerError | undefined;
  #heldBytes = 0;
  #idleTimer: NodeJS.Timeout | undefined;
  #recycled = false;
  #accountFailure: HarnessWorkerSignInFailure | undefined;
  #latestRateLimits: CodexRateLimitsSnapshot | undefined;
  #version: string | undefined;

  private constructor(
    client: CodexStdioClient,
    lifetime: AbortController,
    options: CodexAppServerOptions,
  ) {
    this.client = client;
    this.dedicated = options.dedicated === true;
    this.#lifetime = lifetime;
    this.#log = options.log;
    this.#onEnded = options.onEnded;
    this.#onAccountRequest = options.onAccountRequest;
  }

  static async start(options: CodexAppServerOptions): Promise<CodexAppServer> {
    const lifetime = new AbortController();
    const abort = () => lifetime.abort(options.signal?.reason);
    if (options.signal?.aborted) abort();
    else options.signal?.addEventListener("abort", abort, { once: true });
    let server: CodexAppServer | undefined;
    // Frames route only once the server exists; none arrive before initialize.
    const client = await CodexStdioClient.start({
      onStartupStep: options.onStartupStep,
      appServerArgs: options.appServerArgs,
      transport: options.transport,
      cwd: options.cwd,
      environment: options.environment,
      launch: options.launch,
      ...(options.log ? { log: options.log } : {}),
      onFailure: (error) => {
        if (server) server.#fail(error);
      },
      onMethodMessage: (message, bytes) => {
        if (server) server.#route(message, bytes);
      },
      onProtocolFrame: (frame) => {
        if (server) server.#routeProtocolFrame(frame);
      },
      onRequestTimeout: (method, params, error) => {
        if (!server) return;
        const threadId = isRecord(params) ? optionalString(params.threadId) : undefined;
        const owner = threadId ? server.#owners.get(threadId) : undefined;
        // Once a stop is under way or the conversation already closed, an
        // unanswered turn/interrupt decides nothing: the unload's own evidence decides.
        if (method === "turn/interrupt" && (!owner || owner.stopping)) return;
        // A process that keeps no time takes no new session; the one waiting ends.
        server.recycle();
        owner?.requestTimedOut(error);
      },
      redactions: () => (server ? [...server.#redactions] : []),
      signal: lifetime.signal,
      ...(options.wrapProcessLaunch ? { wrapProcessLaunch: options.wrapProcessLaunch } : {}),
    });
    server = new CodexAppServer(client, lifetime, options);
    if (options.signal) {
      const started = server;
      options.signal.addEventListener("abort", () => void started.close(), { once: true });
      if (options.signal.aborted) void started.close();
    }
    try {
      server.#version = await initializeCodexClient(
        client,
        {
          capabilities: {
            experimentalApi: true,
            mcpServerOpenaiFormElicitation: false,
            optOutNotificationMethods: [...codexOptedOutNotifications],
            requestAttestation: false,
          },
          clientInfo: { name: "opensteer", title: "Opensteer", version: "0.0.0" },
        },
        { log: options.log },
      );
      // A start whose session gave up still ends unless another session comes.
      if (!server.dedicated) server.#idleUnlessAttached();
      return server;
    } catch (error) {
      await server.close();
      throw error;
    }
  }

  /** As the running process itself reports it. */
  get version(): string | undefined {
    return this.#version;
  }

  /** Whether a new session may attach. */
  get usable(): boolean {
    return !this.#ended && !this.#recycled && !this.#failure && !this.client.failed;
  }

  get failure(): OpensteerError | undefined {
    return this.#failure;
  }

  /** Why the latest sign-in request from this process could not be answered, until one is. */
  get accountFailure(): HarnessWorkerSignInFailure | undefined {
    return this.#accountFailure;
  }

  /** Most recently observed account-wide Codex rate-limit snapshot, if any. */
  get latestRateLimits(): CodexRateLimitsSnapshot | undefined {
    return this.#latestRateLimits;
  }

  /** Records a freshly read or notified rate-limit snapshot onto this account server. */
  observeRateLimits(raw: unknown): void {
    const parsed = parseCodexRateLimitsSnapshot(raw);
    if (!parsed) return;
    this.#latestRateLimits = mergeCodexRateLimits(this.#latestRateLimits, parsed);
  }

  /** Whether the process is ending or gone; `close()` settles once it has exited. */
  get ended(): boolean {
    return this.#ended;
  }

  /** True while at least one unclaimed thread parent lookup is still in flight. */
  get hasPendingDiscoveries(): boolean {
    return this.#discovering.size > 0;
  }

  /**
   * Holds the process for a session. `redactions` are the session's
   * capabilities, kept out of the process's stderr diagnostics.
   */
  attach(owner: CodexThreadOwner, redactions: readonly string[]): void {
    if (!this.usable) {
      throw (
        this.#failure ??
        new OpensteerError({
          code: "harness_error",
          message: "Codex app-server no longer accepts sessions",
          retryable: true,
        })
      );
    }
    if (this.dedicated && this.#attached.size > 0 && !this.#attached.has(owner)) {
      throw new Error("A dedicated Codex app-server serves one session");
    }
    clearTimeout(this.#idleTimer);
    this.#idleTimer = undefined;
    this.#attached.add(owner);
    this.addRedactions(redactions);
  }

  addRedactions(redactions: readonly string[]): void {
    for (const value of redactions) {
      if (value.length < 4) continue;
      this.#redactions.delete(value);
      this.#redactions.add(value);
      if (this.#redactions.size > redactionsMax) {
        this.#redactions.delete(this.#redactions.values().next().value!);
      }
    }
  }

  /** Every conversation `owner` holds, its subagents' before its own. */
  threadsOf(owner: CodexThreadOwner): string[] {
    return [...this.#owners]
      .filter(([, current]) => current === owner)
      .map(([threadId]) => threadId);
  }

  /** Ends a session's hold: its conversations no longer route to it. */
  detach(owner: CodexThreadOwner): void {
    if (!this.#attached.delete(owner)) return;
    for (const [threadId, current] of this.#owners) {
      if (current === owner) this.#owners.delete(threadId);
    }
    for (const [key, current] of this.#rpcLogOwners) {
      if (current === owner) this.#rpcLogOwners.delete(key);
    }
    if (this.#attached.size > 0 || this.#ended) return;
    if (this.dedicated || this.#recycled) {
      void this.close();
      return;
    }
    this.#idleUnlessAttached();
  }

  #idleUnlessAttached(): void {
    if (this.#attached.size > 0 || this.#ended) return;
    clearTimeout(this.#idleTimer);
    this.#idleTimer = setTimeout(() => {
      if (this.#attached.size === 0) void this.close();
    }, codexAppServerIdleMs);
    this.#idleTimer.unref();
  }

  /**
   * Routes a conversation's frames to `owner`, those already held included,
   * in the order they arrived. One conversation has one owner at a time.
   */
  claim(threadId: string, owner: CodexThreadOwner): void {
    const current = this.#owners.get(threadId);
    if (current === owner) return;
    if (current) {
      throw new OpensteerError({
        code: "conflict",
        message: "Another Opensteer session holds this Codex conversation",
      });
    }
    this.#owners.set(threadId, owner);
    const held = this.#held.get(threadId);
    if (!held) return;
    clearTimeout(held.expiry);
    this.#held.delete(threadId);
    this.#heldBytes -= held.bytes;
    for (const message of held.frames) {
      if (this.#dispatching) this.#after.push({ message, owner });
      else this.#deliver(owner, message);
    }
  }

  owns(threadId: string, owner: CodexThreadOwner): boolean {
    return this.#owners.get(threadId) === owner;
  }

  /**
   * Registers an observer for `thread/closed` on `threadId` without affecting
   * active unload tracking. Used by `thread/resume` when Codex reports
   * `thread <id> is closing`.
   */
  watchThreadClosed(threadId: string): CodexThreadCloseWatcher {
    const deferred = new Deferred<void>();
    if (this.#ended) {
      deferred.resolve();
    } else {
      let listeners = this.#closeListeners.get(threadId);
      if (!listeners) {
        listeners = new Set();
        this.#closeListeners.set(threadId, listeners);
      }
      listeners.add(deferred);
    }
    let disposed = false;
    const dispose = () => {
      if (disposed) return;
      disposed = true;
      const listeners = this.#closeListeners.get(threadId);
      if (!listeners) return;
      listeners.delete(deferred);
      if (listeners.size === 0) this.#closeListeners.delete(threadId);
    };
    return {
      dispose,
      wait: async (timeoutMs: number, signal?: AbortSignal): Promise<boolean> => {
        if (signal?.aborted) return false;
        let timer: NodeJS.Timeout | undefined;
        let onAbort: (() => void) | undefined;
        try {
          return await Promise.race([
            deferred.promise.then(() => true),
            new Promise<boolean>((resolve) => {
              timer = setTimeout(() => resolve(false), timeoutMs);
              timer.unref?.();
              if (signal) {
                onAbort = () => resolve(false);
                signal.addEventListener("abort", onAbort, { once: true });
              }
            }),
          ]);
        } finally {
          if (timer !== undefined) clearTimeout(timer);
          if (signal && onAbort) signal.removeEventListener("abort", onAbort);
        }
      },
    };
  }

  /** Clears any stale unload waiter once a thread has successfully loaded again. */
  clearUnloadWaiter(threadId: string): void {
    const waiter = this.#unloadWaiters.get(threadId);
    if (!waiter) return;
    this.#unloadWaiters.delete(threadId);
    waiter.resolve();
  }

  /**
   * Unloads a conversation `owner` holds and waits until Codex says it closed:
   * only then does its next load take a new configuration, and only then is
   * whatever the conversation ran — its code-mode session included — gone.
   *
   * Matches T3 Code's `unsubscribeNativeThread`: `status === "notLoaded"`, or
   * `status === "notSubscribed"` when no prior unload waiter is pending, is
   * treated as already unloaded cleanly rather than timing out and killing the
   * shared app-server. False means Codex never confirmed close in time.
   */
  async unload(threadId: string, owner: CodexThreadOwner, timeoutMs: number): Promise<boolean> {
    if (this.#owners.get(threadId) !== owner) return true;
    if (!this.client.failed && !this.#ended) {
      const existing = this.#unloadWaiters.get(threadId);
      const closed = existing ?? new Deferred<void>();
      if (!existing) this.#unloadWaiters.set(threadId, closed);
      let result: unknown;
      try {
        result = await this.client.request("thread/unsubscribe", { threadId }, timeoutMs);
      } catch {
        if (!existing && this.#unloadWaiters.get(threadId) === closed) {
          this.#unloadWaiters.delete(threadId);
        }
        return false;
      }
      const status = isRecord(result) ? optionalString(result.status) : undefined;
      if (status === "notLoaded" || (status === "notSubscribed" && !existing)) {
        if (this.#unloadWaiters.get(threadId) === closed) {
          this.#unloadWaiters.delete(threadId);
        }
        closed.resolve();
      } else {
        try {
          await withTimeout(closed.promise, timeoutMs, {
            timeoutError: () => new Error("Codex did not close the conversation"),
          });
        } catch {
          return false;
        }
      }
    }
    if (this.#owners.get(threadId) === owner) this.#owners.delete(threadId);
    return true;
  }

  /**
   * No new session attaches; the process ends once its sessions have. The
   * account's sign-in changed under it, or it stopped answering in time.
   */
  recycle(): void {
    if (this.#recycled || this.#ended) return;
    this.#recycled = true;
    if (this.#attached.size === 0) void this.close();
  }

  /**
   * Ends the process now and every session on it: something one of them ran
   * could not be proven stopped any other way.
   */
  async retire(
    error: OpensteerError,
    options?: {
      readonly othersInterrupted?: boolean;
      readonly initiator?: CodexThreadOwner;
    },
  ): Promise<void> {
    this.#fail(error, options);
    await this.close();
  }

  close(): Promise<void> {
    this.#closePromise ??= this.#close();
    return this.#closePromise;
  }

  async #close(): Promise<void> {
    this.#end();
    clearTimeout(this.#idleTimer);
    this.#lifetime.abort(new Error("Codex app-server closed"));
    await this.client.close(this.#failure ? 0 : undefined);
  }

  #end(): void {
    if (this.#ended) return;
    this.#ended = true;
    for (const waiter of this.#unloadWaiters.values()) waiter.resolve();
    this.#unloadWaiters.clear();
    for (const listeners of this.#closeListeners.values()) {
      for (const listener of listeners) listener.resolve();
    }
    this.#closeListeners.clear();
    for (const held of this.#held.values()) clearTimeout(held.expiry);
    this.#held.clear();
    this.#heldBytes = 0;
    this.#onEnded?.(this);
  }

  #resolveThreadClosed(threadId: string): void {
    const waiter = this.#unloadWaiters.get(threadId);
    if (waiter) {
      this.#unloadWaiters.delete(threadId);
      waiter.resolve();
    }
    const listeners = this.#closeListeners.get(threadId);
    if (listeners) {
      this.#closeListeners.delete(threadId);
      for (const listener of listeners) listener.resolve();
    }
  }

  #fail(
    error: OpensteerError,
    options?: {
      readonly othersInterrupted?: boolean;
      readonly initiator?: CodexThreadOwner;
    },
  ): void {
    if (this.#failure) return;
    this.#failure = error;
    this.#log?.("warn", "codex.app-server.failed", {
      detail: this.client.redactDiagnostic(error.message),
      sessions: this.#attached.size,
    });
    const owners = [...this.#attached];
    this.#end();
    const interrupted = options?.othersInterrupted === true;
    for (const owner of owners) {
      try {
        const engineRetired = interrupted && owner !== options?.initiator;
        owner.serverFailed(
          error,
          interrupted
            ? { interrupted: true, ...(engineRetired ? { engineRetired: true } : {}) }
            : undefined,
        );
      } catch {
        // One session's teardown cannot keep the others from hearing.
      }
    }
    void this.close();
  }

  /**
   * Routes frames directly without global pausing: claimed threads always
   * receive their frames immediately, while unclaimed threads hold ONLY their
   * own frames until parent discovery or an explicit `claim()` resolves them.
   */
  #route(message: CodexMethodMessage, bytes: number): void {
    this.#dispatch(message, bytes);
  }

  /**
   * Settles once every parent Codex is being asked about has answered or failed,
   * optionally bounded by `timeoutMs`.
   */
  async discoveries(timeoutMs?: number): Promise<void> {
    const waitAll = async () => {
      while (this.#discovering.size > 0) await Promise.allSettled(this.#discovering.values());
    };
    if (timeoutMs === undefined) {
      await waitAll();
      return;
    }
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        waitAll(),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, timeoutMs);
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  #dispatch(message: CodexMethodMessage, bytes: number): void {
    const params = isRecord(message.params) ? message.params : undefined;
    const threadId = messageThreadId(message.method, params);
    if (message.method === "thread/closed" && threadId) {
      this.#resolveThreadClosed(threadId);
    }
    if (!threadId) {
      if (message.method === "account/rateLimits/updated" && params) {
        this.observeRateLimits(params.rateLimits ?? params);
        return;
      }
      // Account-wide news has no conversation to go to, and no session asked.
      if (message.id !== undefined) {
        const id = message.id;
        const answer = this.#onAccountRequest?.(message.method, message.params);
        if (answer) {
          void answer
            .then(
              (result) => {
                this.#accountFailure = undefined;
                return this.client.respond(id, result);
              },
              (error: unknown) => {
                // Only Opensteer's own words, which never hold a credential.
                this.#accountFailure =
                  error instanceof CodexHostSignInError
                    ? error.failure
                    : codexHostSignInFailures.notRenewed;
                return this.client.respondError(id, -32_000, this.#accountFailure.message);
              },
            )
            .catch(() => undefined);
          return;
        }
        void this.client
          .respondError(message.id, -32_601, "Opensteer serves no request outside a conversation")
          .catch(() => undefined);
      }
      return;
    }
    this.#dispatching = true;
    try {
      let owner = this.#owners.get(threadId);
      if (!owner && message.method === "thread/started") {
        const parent = parentThreadId(
          params && isRecord(params.thread) ? params.thread : undefined,
        );
        const parentOwner = parent ? this.#owners.get(parent) : undefined;
        if (parentOwner) {
          this.claim(threadId, parentOwner);
          owner = parentOwner;
        }
      }
      if (owner) this.#deliver(owner, message);
      else this.#hold(threadId, message, bytes);
    } finally {
      this.#dispatching = false;
    }
    while (this.#after.length > 0) {
      const next = this.#after.shift()!;
      this.#deliver(next.owner, next.message);
    }
  }

  #deliver(owner: CodexThreadOwner, message: CodexMethodMessage): void {
    try {
      owner.receive(message);
    } catch (error) {
      this.#log?.("warn", "codex.app-server.frame-failed", {
        detail: this.client.redactDiagnostic(error instanceof Error ? error.message : "unknown"),
        method: message.method,
      });
    }
  }

  /**
   * Holds frames strictly for one unclaimed `threadId` while Codex is asked
   * who spawned it. Active claimed sessions continue receiving notifications
   * without waiting on this discovery.
   */
  #hold(threadId: string, message: CodexMethodMessage, bytes: number): void {
    const now = Date.now();
    for (const [id, held] of this.#held) {
      if (now - held.firstAt <= heldFramesMaxAgeMs && this.#heldBytes + bytes <= heldFramesMaxBytes)
        break;
      this.#drop(id, held);
    }
    if (bytes > heldFramesMaxBytes) {
      this.#drop(threadId, { bytes: 0, firstAt: now, frames: [message] });
      return;
    }
    let held = this.#held.get(threadId);
    if (!held) {
      const entry: HeldFrames = { bytes: 0, firstAt: now, frames: [] };
      // A request among them must not wait on a claim that never comes.
      entry.expiry = setTimeout(() => {
        if (this.#held.get(threadId) === entry) this.#drop(threadId, entry);
      }, heldFramesMaxAgeMs);
      entry.expiry.unref();
      held = entry;
    }
    held.frames.push(message);
    held.bytes += bytes;
    this.#heldBytes += bytes;
    this.#held.set(threadId, held);
    if (this.#discovering.has(threadId)) return;
    void this.#discover(threadId, 0);
  }

  /**
   * A subagent's frames can come before anything its Run's own conversation
   * says of it — a request for approval among them. Codex knows who spawned
   * it: the conversation goes to that one's session, its frames in order.
   */
  #discover(threadId: string, depth: number): Promise<void> {
    const running = this.#discovering.get(threadId);
    if (running) return running;
    const discovery = (async () => {
      try {
        const result = await this.client.request(
          "thread/read",
          { includeTurns: false, threadId },
          parentDiscoveryTimeoutMs,
        );
        const parent = parentThreadId(
          isRecord(result) && isRecord(result.thread) ? result.thread : undefined,
        );
        if (!parent || parent === threadId || this.#owners.has(threadId)) return;
        if (!this.#owners.has(parent) && depth < parentDiscoveryMaxDepth)
          await this.#discover(parent, depth + 1);
        const owner = this.#owners.get(parent);
        if (owner && !this.#owners.has(threadId)) this.claim(threadId, owner);
      } catch {
        // Unclaimed, its frames are dropped once they are stale.
      } finally {
        this.#discovering.delete(threadId);
      }
    })();
    this.#discovering.set(threadId, discovery);
    return discovery;
  }

  /** Frames no session claimed in time belong to no Run; a request among them is refused. */
  #drop(threadId: string, held: HeldFrames): void {
    clearTimeout(held.expiry);
    if (this.#held.get(threadId) === held) this.#held.delete(threadId);
    this.#heldBytes -= held.bytes;
    this.#log?.("warn", "codex.app-server.unclaimed-frames", { frames: held.frames.length });
    for (const frame of held.frames) {
      if (frame.id === undefined) continue;
      void this.client
        .respondError(frame.id, -32_602, "Request does not belong to an Opensteer conversation")
        .catch(() => undefined);
    }
  }

  #routeProtocolFrame(frame: CodexProtocolFrame): void {
    if (this.#attached.size === 0) return;
    if (frame.direction === "stderr") {
      for (const owner of this.#attached) owner.protocolLogger?.logStderr(frame.line);
      return;
    }
    if (frame.direction === "meta") {
      for (const owner of this.#attached) owner.protocolLogger?.logMeta(frame.event, frame.data);
      return;
    }
    const params = isRecord(frame.data) ? frame.data : undefined;
    const threadId = messageThreadId(frame.event, params);
    if (frame.direction === "out") {
      let owner = threadId ? this.#owners.get(threadId) : undefined;
      if (!owner && this.#attached.size === 1) {
        owner = this.#attached.values().next().value;
      }
      if (owner && frame.id !== undefined) {
        const key = requestKey(frame.id);
        this.#rpcLogOwners.set(key, owner);
        if (this.#rpcLogOwners.size > rpcLogOwnersMax) {
          this.#rpcLogOwners.delete(this.#rpcLogOwners.keys().next().value!);
        }
      }
      owner?.protocolLogger?.logOutgoing(frame.event, frame.data);
      return;
    }
    // Incoming notification, server request, or RPC response.
    let owner = threadId ? this.#owners.get(threadId) : undefined;
    if (!owner && frame.id !== undefined) {
      const key = requestKey(frame.id);
      owner = this.#rpcLogOwners.get(key);
      if (owner) this.#rpcLogOwners.delete(key);
    }
    if (owner) {
      owner.protocolLogger?.logIncoming(frame.event, frame.data);
      return;
    }
    if (!threadId && frame.id === undefined) {
      for (const attached of this.#attached) {
        attached.protocolLogger?.logIncoming(frame.event, frame.data);
      }
    }
  }
}

export function isAlreadyInitializedRpcError(error: unknown): boolean {
  return (
    error instanceof OpensteerError &&
    isRecord(error.details) &&
    error.details.method === "initialize" &&
    error.details.rpcCode === -32_600 &&
    /\balready initialized\b/iu.test(error.message)
  );
}

/**
 * Performs the Codex `initialize` -> `initialized` handshake with a bounded
 * timeout (30s default via `lifecycleRequest`) and tolerates `-32600: Already
 * initialized` matching T3 Code's `CodexAdapter`.
 */
export async function initializeCodexClient(
  client: CodexStdioClient,
  params: JsonObject,
  options: {
    readonly log?: HarnessLog | undefined;
    readonly timeoutMs?: number | null | undefined;
    readonly verifyVersion?: boolean | undefined;
  } = {},
): Promise<string | undefined> {
  let raw: unknown;
  try {
    raw =
      options.timeoutMs !== undefined
        ? await client.request("initialize", params, options.timeoutMs)
        : await client.lifecycleRequest("initialize", params);
  } catch (error) {
    if (!isAlreadyInitializedRpcError(error)) throw error;
    options.log?.("info", "codex.app-server.already-initialized");
    await client.notify("initialized", {});
    return undefined;
  }
  const initialize = requireObject(raw, "initialize result");
  const version =
    options.verifyVersion === false
      ? undefined
      : assertSupportedCodexVersion(
          requireString(initialize.userAgent, "initialize result.userAgent"),
        );
  await client.notify("initialized", {});
  return version;
}

export function parseCodexRateLimitsSnapshot(value: unknown): CodexRateLimitsSnapshot | undefined {
  if (!isRecord(value)) return undefined;
  const parseWindow = (raw: unknown): CodexRateLimitWindowSnapshot | undefined => {
    if (
      !isRecord(raw) ||
      typeof raw.usedPercent !== "number" ||
      !Number.isFinite(raw.usedPercent)
    ) {
      return undefined;
    }
    return {
      usedPercent: raw.usedPercent,
      ...(typeof raw.resetsAt === "number" && Number.isFinite(raw.resetsAt)
        ? { resetsAt: raw.resetsAt }
        : raw.resetsAt === null
          ? { resetsAt: null }
          : {}),
      ...(typeof raw.windowDurationMins === "number" && Number.isFinite(raw.windowDurationMins)
        ? { windowDurationMins: raw.windowDurationMins }
        : raw.windowDurationMins === null
          ? { windowDurationMins: null }
          : {}),
    };
  };
  const parseIndividual = (raw: unknown): CodexIndividualLimitSnapshot | undefined => {
    if (
      !isRecord(raw) ||
      typeof raw.remainingPercent !== "number" ||
      !Number.isFinite(raw.remainingPercent)
    ) {
      return undefined;
    }
    return {
      remainingPercent: raw.remainingPercent,
      ...(typeof raw.resetsAt === "number" && Number.isFinite(raw.resetsAt)
        ? { resetsAt: raw.resetsAt }
        : raw.resetsAt === null
          ? { resetsAt: null }
          : {}),
    };
  };
  const primary = value.primary === null ? null : parseWindow(value.primary);
  const secondary = value.secondary === null ? null : parseWindow(value.secondary);
  const individualLimit =
    value.individualLimit === null ? null : parseIndividual(value.individualLimit);
  return {
    ...(typeof value.limitId === "string" || value.limitId === null
      ? { limitId: value.limitId }
      : {}),
    ...(typeof value.planType === "string" || value.planType === null
      ? { planType: value.planType }
      : {}),
    ...(typeof value.rateLimitReachedType === "string" || value.rateLimitReachedType === null
      ? { rateLimitReachedType: value.rateLimitReachedType }
      : {}),
    ...(typeof value.spendControlReached === "boolean" || value.spendControlReached === null
      ? { spendControlReached: value.spendControlReached }
      : {}),
    ...(primary !== undefined ? { primary } : {}),
    ...(secondary !== undefined ? { secondary } : {}),
    ...(individualLimit !== undefined ? { individualLimit } : {}),
  };
}

export function mergeCodexRateLimits(
  previous: CodexRateLimitsSnapshot | undefined,
  next: CodexRateLimitsSnapshot,
): CodexRateLimitsSnapshot | undefined {
  if (next.limitId && next.limitId !== "codex") return previous;
  if (!previous) return next;
  return {
    ...previous,
    ...(next.limitId === undefined ? {} : { limitId: next.limitId }),
    ...(next.planType === undefined ? {} : { planType: next.planType }),
    ...(next.rateLimitReachedType === undefined
      ? {}
      : { rateLimitReachedType: next.rateLimitReachedType }),
    ...(next.spendControlReached === undefined
      ? {}
      : { spendControlReached: next.spendControlReached }),
    ...(next.primary === undefined ? {} : { primary: next.primary }),
    ...(next.secondary === undefined ? {} : { secondary: next.secondary }),
    ...(next.individualLimit === undefined ? {} : { individualLimit: next.individualLimit }),
  };
}

/** The conversation a frame is about: `thread/started` names it in its thread. */
function messageThreadId(
  method: string,
  params: Readonly<Record<string, unknown>> | undefined,
): string | undefined {
  if (!params) return undefined;
  const direct = optionalString(params.threadId) ?? optionalString(params.conversationId);
  if (direct) return direct;
  if ((method === "thread/started" || method === "thread/closed") && isRecord(params.thread))
    return optionalString(params.thread.id);
  return undefined;
}

/** A spawned subagent's conversation names the one that spawned it. */
function parentThreadId(thread: Readonly<Record<string, unknown>> | undefined): string | undefined {
  if (!thread) return undefined;
  const direct = optionalString(thread.parentThreadId);
  if (direct) return direct;
  const source = isRecord(thread.source) ? thread.source : undefined;
  const subAgent = source && isRecord(source.subAgent) ? source.subAgent : undefined;
  const spawn = subAgent && isRecord(subAgent.thread_spawn) ? subAgent.thread_spawn : undefined;
  return spawn ? optionalString(spawn.parent_thread_id) : undefined;
}

export function assertSupportedCodexVersion(userAgent: string): string {
  // app-server intentionally brands its user agent for the invoking client in
  // some launch environments (for example `opensteer/0.154.0`) and as Codex
  // Desktop in others. The app-server version remains the first semver token.
  const version = /(?:^|\s|\/)(\d+\.\d+\.\d+)(?:\s|$)/u.exec(userAgent)?.[1];
  if (!version || !meetsMinimumVersion(version, MINIMUM_CODEX_CLI_VERSION)) {
    throw protocolError(
      `Codex CLI ${version ?? "of an unknown version"} is older than Opensteer supports; update it to ${MINIMUM_CODEX_CLI_VERSION} or newer`,
      { details: { minimumVersion: MINIMUM_CODEX_CLI_VERSION, userAgent, version } },
    );
  }
  return version;
}
