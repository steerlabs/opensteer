import { spawn, type ChildProcess } from "node:child_process";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { join } from "node:path";
import { connectLivenessRefreshIntervalMilliseconds } from "@opensteer/control-plane-protocol";
import type { PersonalRemoteAccessService } from "./personal-remote-access-service.js";

/** How long a connector just started has to reach Cloudflare before it counts as offline. */
const connectorStartupMs = 30_000;

/**
 * The longest pause between two starts, in checks (a minute each), and how long a connector must
 * stay ready to count as recovered. Every start costs the Account a whole tunnel set-up. What heals
 * outside this Home (Cloudflare, a name server) tells it nothing, so this is also the longest a
 * repaired Home stays away. A shorter time to recover would let a connector that keeps ending start
 * more often than one that never works.
 */
const longestPauseChecks = 5;

/** How long the same ending stays unsaid after it was told. */
const sameEndingMs = 6 * 60 * 60_000;

/** How a connector ended by itself. Its output is never read or logged: it can hold secrets. */
export interface ConnectorEnding {
  /** Its exit code, or the system's code (`ENOENT`) when it could not be started. */
  readonly code: number | string | null;
  readonly signal: NodeJS.Signals | null;
  readonly livedMs: number;
  readonly wasReady: boolean;
}

interface RunningConnector {
  readonly process: ChildProcess;
  readonly metricsPort: number;
  readonly startedAt: number;
  wasReady: boolean;
  /** Since when every check found it ready. */
  readySince: number | undefined;
}

type ManagedRemoteAccess = Pick<
  PersonalRemoteAccessService,
  | "ensureManagedConnect"
  | "managedConnectLink"
  | "publishManagedProjection"
  | "underManagedConnectLink"
>;

/** Where the Host image carries `cloudflared` (deploy/container/Containerfile). */
export const managedConnectorBinary = "/usr/local/bin/cloudflared";

/**
 * A Cloud Computer's connector: `cloudflared` for its Opensteer's Connect route, run beside the
 * Host the way the Mac app runs it beside a Mac's Host. The Host asks the Account for the tunnel
 * token with its own deployment credential (`ensureManagedConnect`), hands it to `cloudflared` in
 * a file only it can read, points the tunnel at itself on loopback, and reports the connector's
 * liveness to the Account every minute. One that keeps ending is started again after longer and
 * longer pauses. A connector belongs to the Account link it was started for: when that changes, it
 * is stopped and the pause is over. Closing it (a superseded Host, a Host shutting down)
 * stops `cloudflared` and removes the token for good; the Account deletes the tunnel itself when
 * Opensteer moves, so a connector that somehow outlived its Host reaches nothing.
 */
export class ManagedConnector {
  readonly #remoteAccess: ManagedRemoteAccess;
  readonly #binaryPath: string;
  readonly #directory: string;
  readonly #localOrigin: string;
  readonly #spawn: typeof spawn;
  readonly #fetch: typeof globalThis.fetch;
  readonly #intervalMs: number;
  readonly #onEnded: (ending: ConnectorEnding) => void;
  readonly #onError: (error: unknown) => void;
  /** When each kind of ending was last told: of two that take turns, neither is news every time. */
  readonly #told = new Map<string, number>();
  #child: RunningConnector | undefined;
  /** The Account link the connector, or the pause after it, belongs to. */
  #link: string | null = null;
  #starts = 0;
  #pausedUntil = 0;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #running: Promise<void> | undefined;
  #again = false;
  #closed = false;

  constructor(options: {
    readonly remoteAccess: ManagedRemoteAccess;
    /** The Host's own private directory for the token; nothing else reads it. */
    readonly directory: string;
    /** The Host on loopback, inside the VM: the only target the Account's tunnel accepts. */
    readonly localOrigin: string;
    readonly binaryPath?: string;
    readonly spawn?: typeof spawn;
    readonly fetch?: typeof globalThis.fetch;
    readonly intervalMs?: number;
    /** A connector ended by itself or its program could not run; the same is told once in six hours. */
    readonly onEnded: (ending: ConnectorEnding) => void;
    readonly onError: (error: unknown) => void;
  }) {
    this.#remoteAccess = options.remoteAccess;
    this.#binaryPath = options.binaryPath ?? managedConnectorBinary;
    this.#directory = options.directory;
    this.#localOrigin = options.localOrigin;
    this.#spawn = options.spawn ?? spawn;
    this.#fetch = options.fetch ?? globalThis.fetch;
    this.#intervalMs = options.intervalMs ?? connectLivenessRefreshIntervalMilliseconds;
    this.#onEnded = options.onEnded;
    this.#onError = options.onError;
  }

  start(): void {
    if (this.#closed || this.#running || this.#timer) return;
    this.#schedule(0);
  }

  /** The Account link has just changed: the next step now, not at the next check or after a pause. */
  linked(): void {
    if (this.#running) this.#again = true;
    else if (this.#timer) {
      clearTimeout(this.#timer);
      this.#endPause();
      this.#schedule(0);
    }
  }

  /** Runs one step now: starts the connector when it is not running, then reports its liveness. */
  async tick(): Promise<void> {
    if (this.#closed) return;
    const link = await this.#remoteAccess.managedConnectLink();
    if (this.#closed) return;
    if (link !== this.#link) {
      this.#link = link;
      this.#endPause();
      await this.#stop();
      if (this.#closed) return;
    }
    // Not linked to its Account (a Cloud Computer before its claim): nothing to connect.
    if (link === null) return;
    if (!this.#child && performance.now() >= this.#pausedUntil) await this.#connect();
    let ready = false;
    // A connector just started gets a while to reach Cloudflare before it is reported offline.
    for (let child = this.#child; child && !this.#closed; child = this.#child) {
      const answered = await this.#ready(child.metricsPort);
      const now = performance.now();
      child.wasReady ||= answered;
      child.readySince = answered ? (child.readySince ?? now) : undefined;
      if (now - (child.readySince ?? now) >= longestPauseChecks * this.#intervalMs)
        this.#starts = 0;
      // It can end while it is asked: only one that still runs is ready.
      ready = answered && this.#child === child;
      if (ready || now - child.startedAt > connectorStartupMs) break;
      // The next check follows at once, and goes on waiting if the link is still the same.
      if (this.#again) return;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    if (this.#closed) return;
    await this.#remoteAccess.publishManagedProjection(ready ? "ready" : "offline");
  }

  async close(): Promise<void> {
    this.#closed = true;
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = undefined;
    await this.#running?.catch(() => undefined);
    await this.#stop();
  }

  #schedule(delayMs: number): void {
    this.#timer = setTimeout(() => {
      this.#timer = undefined;
      this.#running = this.tick()
        .catch((error: unknown) => this.#onError(error))
        .finally(() => {
          this.#running = undefined;
          if (this.#again) this.#endPause();
          if (!this.#closed) this.#schedule(this.#again ? 0 : this.#intervalMs);
          this.#again = false;
        });
    }, delayMs);
    this.#timer.unref?.();
  }

  /** Asks the Account for the tunnel and starts its connector. */
  async #connect(): Promise<void> {
    // Counted before it is asked for: the Account can have done all of it and its answer be lost.
    this.#starts += 1;
    // The first retry comes at the next check, the later ones after two, four and at most five.
    const checks = this.#starts === 1 ? 0 : Math.min(longestPauseChecks, 2 ** (this.#starts - 1));
    this.#pausedUntil = performance.now() + checks * this.#intervalMs;
    const credential = await this.#remoteAccess.ensureManagedConnect(this.#localOrigin);
    if (!credential || this.#closed) return;
    this.#link = credential.link;
    try {
      await this.#launch(credential.link, credential.tunnelToken);
    } catch (error) {
      // Such as a full disk: told whole, and the Home is still reported offline.
      this.#onError(error);
    }
  }

  #endPause(): void {
    this.#starts = 0;
    this.#pausedUntil = 0;
  }

  #ended(ending: ConnectorEnding): void {
    // With the same exit code, one without a network ends in a second and a refused one in a minute.
    const slow = ending.livedMs > connectorStartupMs;
    const kind = [ending.code, ending.signal, ending.wasReady, slow].join(" ");
    const now = performance.now();
    if (now - (this.#told.get(kind) ?? -Infinity) < sameEndingMs) return;
    this.#told.set(kind, now);
    this.#onEnded(ending);
  }

  async #launch(link: string, tunnelToken: string): Promise<void> {
    await mkdir(this.#directory, { recursive: true, mode: 0o700 });
    await writeFile(this.#tokenFile(), tunnelToken, { mode: 0o600 });
    const metricsPort = await freeLoopbackPort();
    // The link can have changed since the Account answered, or this Host be closing after a wait for
    // it: then this start is dropped.
    await this.#remoteAccess.underManagedConnectLink(link, () => {
      if (!this.#closed) this.#spawnConnector(metricsPort);
    });
  }

  #spawnConnector(metricsPort: number): void {
    const child = this.#spawn(
      this.#binaryPath,
      [
        "tunnel",
        "--no-autoupdate",
        // The Host is stopping too; long-lived tunnel sockets cannot drain on their own.
        "--grace-period",
        "0s",
        "--loglevel",
        "warn",
        "--metrics",
        `127.0.0.1:${metricsPort}`,
        "run",
        "--token-file",
        this.#tokenFile(),
      ],
      {
        cwd: this.#directory,
        env: { PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin" },
        shell: false,
        stdio: "ignore",
      },
    );
    const startedAt = performance.now();
    const running: RunningConnector = {
      process: child,
      metricsPort,
      startedAt,
      wasReady: false,
      readySince: undefined,
    };
    this.#child = running;
    const exited = (code: number | string | null, signal: NodeJS.Signals | null) => {
      // One that was stopped here is not `#child` any more, and its end is no news.
      if (this.#child !== running) return;
      this.#child = undefined;
      const livedMs = Math.round(performance.now() - startedAt);
      this.#ended({ code, signal, livedMs, wasReady: running.wasReady });
    };
    child.once("exit", exited);
    child.once("error", (error) => exited(errorCode(error), null));
  }

  async #ready(metricsPort: number): Promise<boolean> {
    try {
      const response = await this.#fetch(`http://127.0.0.1:${metricsPort}/ready`, {
        cache: "no-store",
        redirect: "error",
        signal: AbortSignal.timeout(5_000),
      });
      await response.body?.cancel();
      return response.status === 200;
    } catch {
      return false;
    }
  }

  async #stop(): Promise<void> {
    const child = this.#child;
    this.#child = undefined;
    if (child && child.process.exitCode === null && child.process.signalCode === null) {
      const exited = new Promise<void>((resolve) => child.process.once("exit", () => resolve()));
      child.process.kill("SIGTERM");
      const killed = setTimeout(() => child.process.kill("SIGKILL"), 5_000);
      await exited;
      clearTimeout(killed);
    }
    await rm(this.#tokenFile(), { force: true });
  }

  #tokenFile(): string {
    return join(this.#directory, "tunnel-token");
  }
}

function errorCode(error: unknown): string | null {
  return error instanceof Error && "code" in error && typeof error.code === "string"
    ? error.code
    : null;
}

async function freeLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() =>
        typeof address === "object" && address
          ? resolve(address.port)
          : reject(new Error("No loopback port was free for the connector's metrics")),
      );
    });
  });
}
