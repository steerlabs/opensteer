import { OpensteerError } from "@opensteer/core";
import { resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  opencodeInspectionConfiguration,
  writeOpencodeConfigurationFile,
  type OpencodeCompatibleModelDefinition,
} from "./configuration.js";
import {
  OpencodeServer,
  type OpencodeServerOptions,
  type RunningOpencodeServer,
} from "./server.js";
import { OpencodeServerLedger, type ProcessInspector } from "./server-ledger.js";

export const defaultOpencodeIdleShutdownMs = 30_000;

export type OpencodeServerMode = "inspect" | "run";

export interface OpencodeSessionConfigContribution {
  readonly baseUrl: string | undefined;
  readonly providerId: string;
  readonly sourceId: string;
  readonly skillsDirectory?: string;
  readonly fallbackInstructionsFile?: string;
  readonly compatibleModel?: OpencodeCompatibleModelDefinition;
}

export interface OpencodeServerLease {
  readonly server: RunningOpencodeServer;
  readonly mode: OpencodeServerMode;
  readonly shared: boolean;
  release(): Promise<void>;
  /**
   * Releases this lease and immediately stops the server if no other borrower
   * holds a lease on it. Healthy sibling borrowers keep running undisturbed.
   */
  releaseAndStopIfIdle(): Promise<void>;
  /** Stops ONLY the server instance this lease attached to. */
  retire(): Promise<void>;
  /**
   * Releases this lease, waits for any sibling borrowers on the same server
   * to release (honoring `signal`), and stops that server once drained so
   * another session's active turn is never killed mid-flight.
   */
  retireWhenIdle(signal?: AbortSignal): Promise<void>;
}

export interface OpencodeServerAcquireRequest {
  readonly mode: OpencodeServerMode;
  readonly shared: boolean;
  readonly signal?: AbortSignal;
  readonly immediateCloseOnRelease?: boolean;
  readonly buildOptions: (
    ledger: OpencodeServerLedger,
  ) => Promise<OpencodeServerOptions> | OpencodeServerOptions;
}

export interface OpencodeServerOwnerOptions {
  readonly dataHome: string;
  readonly stateHome: string;
  readonly idleShutdownMs?: number;
  readonly inspector?: ProcessInspector;
  readonly startServer?: (options: OpencodeServerOptions) => Promise<RunningOpencodeServer>;
}

interface InternalLease {
  readonly server: RunningOpencodeServer;
  readonly mode: OpencodeServerMode;
  readonly shared: boolean;
  readonly immediateCloseOnRelease: boolean;
  released: boolean;
}

/**
 * Shared ref-counted lifecycle owner for a single OpenCode profile (`dataHome`).
 * Guarantees at most one `opencode serve` process accesses a profile's SQLite
 * database at a time, keeps the server warm for 30s idle after the last borrower
 * releases, reaps orphaned previous-run processes on startup via
 * `OpencodeServerLedger`, and tears down cleanly on `closeIdle()`/`close()`.
 */
export class OpencodeServerOwner {
  readonly dataHome: string;
  readonly stateHome: string;
  readonly ledger: OpencodeServerLedger;
  /** The person's MCP servers signed in to beside this server, which it doesn't notice itself. */
  readonly mcpServersSignedIn = new Set<string>();
  readonly #idleShutdownMs: number;
  readonly #startServer: (options: OpencodeServerOptions) => Promise<RunningOpencodeServer>;

  #mutex: Promise<void> = Promise.resolve();
  #server: RunningOpencodeServer | undefined;
  #mode: OpencodeServerMode | undefined;
  readonly #borrowers = new Set<InternalLease>();
  #idleTimer: ReturnType<typeof setTimeout> | undefined;
  #reapedOrphans = false;
  #closed = false;
  #drainedWaiters: (() => void)[] = [];
  readonly #sessionConfigs = new Map<string, OpencodeSessionConfigContribution>();
  #writtenProfileConfig: Record<string, unknown> | undefined;

  constructor(options: OpencodeServerOwnerOptions) {
    this.dataHome = resolve(options.dataHome);
    this.stateHome = resolve(options.stateHome);
    this.#idleShutdownMs = options.idleShutdownMs ?? defaultOpencodeIdleShutdownMs;
    this.#startServer = options.startServer ?? ((opts) => OpencodeServer.start(opts));
    this.ledger = new OpencodeServerLedger({
      stateDir: this.stateHome,
      ...(options.inspector ? { inspector: options.inspector } : {}),
    });
  }

  get borrowers(): number {
    return this.#borrowers.size;
  }

  get currentServer(): RunningOpencodeServer | undefined {
    return this.#server?.isRunning ? this.#server : undefined;
  }

  async syncProfileConfig(
    configHome: string,
    sessionKey: string,
    contribution: OpencodeSessionConfigContribution,
  ): Promise<{ readonly changed: boolean; readonly document: Record<string, unknown> }> {
    return this.#withMutex(async () => {
      this.#sessionConfigs.set(sessionKey, contribution);
      return this.#writeMergedProfileConfig(configHome, contribution);
    });
  }

  async unregisterProfileConfig(configHome: string, sessionKey: string): Promise<void> {
    await this.#withMutex(async () => {
      const removed = this.#sessionConfigs.get(sessionKey);
      if (!removed) return;
      this.#sessionConfigs.delete(sessionKey);
      const fallback = this.#sessionConfigs.values().next().value ?? removed;
      await this.#writeMergedProfileConfig(configHome, fallback).catch(() => undefined);
    });
  }

  async #writeMergedProfileConfig(
    configHome: string,
    base: OpencodeSessionConfigContribution,
  ): Promise<{ readonly changed: boolean; readonly document: Record<string, unknown> }> {
    const skills = new Set<string>();
    const instructions = new Set<string>();
    const compatibleByModel = new Map<string, OpencodeCompatibleModelDefinition>();
    for (const entry of this.#sessionConfigs.values()) {
      if (entry.skillsDirectory) skills.add(entry.skillsDirectory);
      if (entry.fallbackInstructionsFile) instructions.add(entry.fallbackInstructionsFile);
      if (entry.compatibleModel)
        compatibleByModel.set(entry.compatibleModel.modelId, entry.compatibleModel);
    }
    const compatibleModels = [...compatibleByModel.values()];
    const document: Record<string, unknown> = {
      ...opencodeInspectionConfiguration({
        baseUrl: base.baseUrl,
        providerId: base.providerId,
        sourceId: base.sourceId,
        ...(compatibleModels.length > 0 ? { compatibleModels } : {}),
      }),
      ...(instructions.size > 0 ? { instructions: [...instructions] } : {}),
      ...(skills.size > 0 ? { skills: [...skills] } : {}),
    };
    if (isDeepStrictEqual(document, this.#writtenProfileConfig)) {
      return { changed: false, document };
    }
    await writeOpencodeConfigurationFile(configHome, document);
    this.#writtenProfileConfig = document;
    return { changed: true, document };
  }

  #withMutex<T>(work: () => Promise<T>): Promise<T> {
    const previous = this.#mutex;
    let release!: () => void;
    this.#mutex = new Promise<void>((resolveMutex) => {
      release = resolveMutex;
    });
    return previous
      .catch(() => undefined)
      .then(work)
      .finally(() => release());
  }

  #cancelIdleTimer(): void {
    if (this.#idleTimer !== undefined) {
      clearTimeout(this.#idleTimer);
      this.#idleTimer = undefined;
    }
  }

  #notifyDrained(): void {
    if (this.#borrowers.size > 0) return;
    for (const waiter of this.#drainedWaiters.splice(0)) waiter();
  }

  async #stopCurrent(expected?: RunningOpencodeServer): Promise<void> {
    if (expected !== undefined && this.#server !== expected) return;
    const server = this.#server;
    this.#cancelIdleTimer();
    this.#server = undefined;
    this.#mode = undefined;
    if (server) {
      for (const lease of this.#borrowers) {
        if (lease.server === server) {
          lease.released = true;
          this.#borrowers.delete(lease);
        }
      }
      this.#notifyDrained();
      await server.stop().catch(() => undefined);
    }
  }

  #watchServerExit(server: RunningOpencodeServer): void {
    void server.exited.then(() =>
      this.#withMutex(async () => {
        if (this.#server !== server) return;
        this.#cancelIdleTimer();
        this.#server = undefined;
        this.#mode = undefined;
        for (const lease of this.#borrowers) {
          if (lease.server === server) {
            lease.released = true;
            this.#borrowers.delete(lease);
          }
        }
        // Re-check ledger on next startup after an unexpected crash.
        this.#reapedOrphans = false;
        this.#notifyDrained();
      }),
    );
  }

  #createDrainWaiter(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) return Promise.reject(signal.reason);
    return new Promise<void>((resolveWaiter, rejectWaiter) => {
      const wake = () => {
        signal?.removeEventListener("abort", onAbort);
        resolveWaiter();
      };
      const onAbort = () => {
        const index = this.#drainedWaiters.indexOf(wake);
        if (index >= 0) this.#drainedWaiters.splice(index, 1);
        rejectWaiter(signal?.reason);
      };
      this.#drainedWaiters.push(wake);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  async acquire(request: OpencodeServerAcquireRequest): Promise<OpencodeServerLease> {
    while (true) {
      request.signal?.throwIfAborted();
      let drainWaiter: Promise<void> | undefined;
      const acquired = await this.#withMutex<InternalLease | undefined>(async () => {
        if (this.#closed) {
          throw new OpensteerError({
            code: "harness_error",
            message: "The OpenCode server owner has already shut down.",
          });
        }
        this.#cancelIdleTimer();

        if (this.#server) {
          if (!this.#server.isRunning) {
            await this.#stopCurrent(this.#server);
          } else {
            // A running "run" server serves both sessions and inspections (inspections
            // query with their private inspection directory as `location[directory]`).
            // An "inspect" server has `OPENCODE_DISABLE_PROJECT_CONFIG=1`, so a "run"
            // borrower must replace it once any active inspect borrow completes.
            const compatible = request.mode === "inspect" || this.#mode === "run";
            if (compatible) {
              const lease: InternalLease = {
                server: this.#server,
                mode: this.#mode ?? request.mode,
                shared: request.shared,
                immediateCloseOnRelease: request.immediateCloseOnRelease ?? false,
                released: false,
              };
              this.#borrowers.add(lease);
              return lease;
            }
            if (this.#borrowers.size > 0) {
              // Register waiter BEFORE releasing mutex to avoid lost wakeups.
              drainWaiter = this.#createDrainWaiter(request.signal);
              return undefined;
            }
            await this.#stopCurrent(this.#server);
          }
        }

        if (!this.#reapedOrphans) {
          await this.ledger.reapOrphans();
          this.#reapedOrphans = true;
        }

        const options = await request.buildOptions(this.ledger);
        const server = await this.#startServer({
          ...options,
          mode: request.mode,
          ledger: this.ledger,
        });
        this.#server = server;
        this.#mode = request.mode;
        this.#watchServerExit(server);
        const lease: InternalLease = {
          server,
          mode: request.mode,
          shared: request.shared,
          immediateCloseOnRelease: request.immediateCloseOnRelease ?? false,
          released: false,
        };
        this.#borrowers.add(lease);
        return lease;
      });

      if (drainWaiter) {
        await drainWaiter;
        continue;
      }
      if (!acquired) continue;

      return {
        server: acquired.server,
        mode: acquired.mode,
        shared: acquired.shared,
        release: () => this.#release(acquired),
        releaseAndStopIfIdle: () => this.#releaseAndStopIfIdle(acquired),
        retire: () => this.retire(acquired.server),
        retireWhenIdle: (signal) => this.#retireWhenIdle(acquired, signal),
      };
    }
  }

  async #release(lease: InternalLease): Promise<void> {
    await this.#withMutex(async () => {
      if (lease.released) return;
      lease.released = true;
      this.#borrowers.delete(lease);
      this.#notifyDrained();
      if (this.#server !== lease.server || this.#borrowers.size > 0) return;
      this.#cancelIdleTimer();
      if (this.#closed || lease.immediateCloseOnRelease || this.#idleShutdownMs <= 0) {
        await this.#stopCurrent(lease.server);
        return;
      }
      const target = lease.server;
      this.#idleTimer = setTimeout(() => {
        void this.#withMutex(async () => {
          if (this.#server !== target || this.#borrowers.size > 0) return;
          this.#idleTimer = undefined;
          await this.#stopCurrent(target);
        });
      }, this.#idleShutdownMs);
      this.#idleTimer.unref?.();
    });
  }

  async #releaseAndStopIfIdle(lease: InternalLease): Promise<void> {
    await this.#withMutex(async () => {
      if (!lease.released) {
        lease.released = true;
        this.#borrowers.delete(lease);
        this.#notifyDrained();
      }
      if (this.#server !== lease.server || this.#borrowers.size > 0) return;
      this.#cancelIdleTimer();
      await this.#stopCurrent(lease.server);
    });
  }

  async #retireWhenIdle(lease: InternalLease, signal?: AbortSignal): Promise<void> {
    while (true) {
      let drainWaiter: Promise<void> | undefined;
      const done = await this.#withMutex(async () => {
        if (!lease.released) {
          lease.released = true;
          this.#borrowers.delete(lease);
          this.#notifyDrained();
        }
        if (this.#server !== lease.server) return true;
        if (!lease.server.isRunning || this.#borrowers.size === 0) {
          this.#cancelIdleTimer();
          await this.#stopCurrent(lease.server);
          return true;
        }
        drainWaiter = this.#createDrainWaiter(signal);
        return false;
      });
      if (done) return;
      if (drainWaiter) await drainWaiter;
    }
  }

  async retire(server?: RunningOpencodeServer): Promise<void> {
    await this.#withMutex(async () => {
      await this.#stopCurrent(server);
    });
  }

  async closeIdle(): Promise<void> {
    await this.#withMutex(async () => {
      if (this.#borrowers.size > 0) return;
      await this.#stopCurrent();
    });
  }

  async close(): Promise<void> {
    await this.#withMutex(async () => {
      this.#closed = true;
      await this.#stopCurrent();
    });
  }
}

export class OpencodeServerPool {
  readonly #owners = new Map<string, OpencodeServerOwner>();

  ownerFor(options: OpencodeServerOwnerOptions): OpencodeServerOwner {
    const key = resolve(options.dataHome);
    let existing = this.#owners.get(key);
    if (!existing) {
      existing = new OpencodeServerOwner(options);
      this.#owners.set(key, existing);
    }
    return existing;
  }

  async closeIdle(): Promise<void> {
    await Promise.all([...this.#owners.values()].map((owner) => owner.closeIdle()));
  }

  async close(): Promise<void> {
    const owners = [...this.#owners.values()];
    this.#owners.clear();
    await Promise.all(owners.map((owner) => owner.close()));
  }
}
