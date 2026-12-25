import { spawn, type ChildProcess } from "node:child_process";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { join } from "node:path";
import { connectLivenessRefreshIntervalMilliseconds } from "@opensteer/control-plane-protocol";
import { AccountUnreachable } from "./account-directory-client.js";
import type { PersonalRemoteAccessService } from "./personal-remote-access-service.js";

/** How long a connector just started has to reach Cloudflare before it counts as offline. */
const connectorStartupMs = 30_000;

/**
 * The longest pause between two starts, in checks (a minute each), and how long a connector must
 * stay ready to count as recovered. Every start costs the Account a whole tunnel set-up. What heals
 * outside this Home (Cloudflare, a name server) tells it nothing, so this is also the longest a
 * repaired Home stays away: five minutes, as `AccountRetry` waits. A shorter time to recover would
 * let a connector that keeps ending start more often than one that never works.
 */
const longestPauseChecks = 5;

/** How long the same ending stays unsaid after it was logged. */
const sameEndingMs = 6 * 60 * 60_000;

/** What `cloudflared` 2026.10.0 writes before it gives up, as words of ours that hold nothing of it. */
const connectorFailures = [
  ["token-unusable", /tunnel token is not valid|failed to read token file/iu],
  ["port-taken", /error opening metrics server listener/iu],
  ["cloudflare-not-found", /error looking up cloudflare edge/iu],
  ["tunnel-refused", /register tunnel error|unauthorized/iu],
  ["cloudflare-unreachable", /failed to dial to edge|unable to establish connection with/iu],
] as const;

/** Why a connector is not running any more: safe to log, it holds no token, address or output. */
export interface ConnectorEnding {
  readonly reason: "not-started" | "unknown" | (typeof connectorFailures)[number][0];
  /** Its exit code, or the system's code (`ENOENT`) when it could not be started. */
  readonly code: number | string | null;
  readonly signal: NodeJS.Signals | null;
  readonly livedMs: number;
  readonly wasReady: boolean;
  /** Starts since a connector last stayed up, this one included. */
  readonly starts: number;
}

interface RunningConnector {
  readonly process: ChildProcess;
  readonly metricsPort: number;
  readonly startedAt: number;
  /** What its output says goes wrong since it was last seen ready. */
  reason: ConnectorEnding["reason"];
  wasReady: boolean;
  /** Checks in a row that found it ready. */
  readyChecks: number;
}

type ManagedRemoteAccess = Pick<
  PersonalRemoteAccessService,
  "ensureManagedConnect" | "managedConnectLink" | "publishManagedProjection"
>;

/** Where the Host image carries `cloudflared` (deploy/container/Containerfile). */
export const managedConnectorBinary = "/usr/local/bin/cloudflared";

/**
 * A Cloud Computer's connector: `cloudflared` for its Opensteer's Connect route, run beside the
 * Host the way the Mac app runs it beside a Mac's Host. The Host asks the Account for the tunnel
 * token with its own deployment credential (`ensureManagedConnect`), hands it to `cloudflared` in
 * a file only it can read, points the tunnel at itself on loopback, and reports the connector's
 * liveness to the Account every minute. A connector that keeps ending is started again after longer
 * and longer pauses; another link ends the pause. Closing it (a superseded Host, a Host shutting down)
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
  /** When each ending was last logged. */
  readonly #said = new Map<string, number>();
  #child: RunningConnector | undefined;
  /** The Account link the connector, or the pause after it, belongs to. */
  #link: string | undefined;
  #starts = 0;
  #pausedChecks = 0;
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
    /** A connector ended by itself or could not start; the same ending is told once in six hours. */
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
    if (link !== null && link !== this.#link) {
      // What failed, or still runs, belongs to the link before this one.
      this.#link = link;
      this.#endPause();
      await this.#stop();
    }
    const paused = this.#pausedChecks > 0;
    if (paused) this.#pausedChecks -= 1;
    if (!this.#child) {
      // Not linked to its Account yet (a Cloud Computer before its claim): nothing to connect.
      if (link === null) return;
      if (!paused && !(await this.#start())) return;
    }
    let ready = false;
    // A connector just started gets a while to reach Cloudflare before it is reported offline.
    for (let child = this.#child; child && !this.#closed; child = this.#child) {
      const answered = await this.#ready(child.metricsPort);
      if (answered) {
        child.wasReady = true;
        child.reason = "unknown";
      }
      // It can end while it is asked: only one that still runs is ready.
      ready = answered && this.#child === child;
      child.readyChecks = ready ? child.readyChecks + 1 : 0;
      if (child.readyChecks > longestPauseChecks) this.#starts = 0;
      if (ready || Date.now() - child.startedAt > connectorStartupMs) break;
      // The next check follows at once and goes on waiting, unless the link is another one.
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

  /** Asks the Account for the tunnel and starts its connector; false when nothing is linked. */
  async #start(): Promise<boolean> {
    let credential;
    try {
      credential = await this.#remoteAccess.ensureManagedConnect(this.#localOrigin);
    } catch (error) {
      // An Account that was not reached did no work, and the network can be back any moment. One
      // that was too slow to answer may have done all of it.
      if (
        !(error instanceof AccountUnreachable) ||
        (error.cause instanceof Error && error.cause.name === "TimeoutError")
      )
        this.#pause();
      throw error;
    }
    if (!credential || this.#closed) return false;
    this.#link = credential.link;
    this.#pause();
    try {
      await this.#launch(credential.tunnelToken);
    } catch (error) {
      this.#ended({ reason: "not-started", code: errorCode(error), signal: null });
    }
    return true;
  }

  /** Counts a start: the first retry comes at the next check, each later one waits twice as long. */
  #pause(): void {
    this.#starts += 1;
    this.#pausedChecks = Math.min(longestPauseChecks, 2 ** (this.#starts - 1)) - 1;
  }

  #endPause(): void {
    this.#starts = 0;
    this.#pausedChecks = 0;
  }

  #ended(
    ending: Pick<ConnectorEnding, "reason" | "code" | "signal">,
    running?: RunningConnector,
  ): void {
    const now = Date.now();
    const wasReady = running?.wasReady ?? false;
    const key = [ending.reason, ending.code, ending.signal, wasReady].join(" ");
    const said = this.#said.get(key);
    if (said !== undefined && now - said < sameEndingMs) return;
    this.#said.set(key, now);
    const livedMs = running ? now - running.startedAt : 0;
    this.#onEnded({ ...ending, livedMs, wasReady, starts: this.#starts });
  }

  async #launch(tunnelToken: string): Promise<void> {
    await mkdir(this.#directory, { recursive: true, mode: 0o700 });
    const tokenFile = this.#tokenFile();
    await writeFile(tokenFile, tunnelToken, { mode: 0o600 });
    const metricsPort = await freeLoopbackPort();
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
        tokenFile,
      ],
      {
        cwd: this.#directory,
        env: { PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin" },
        shell: false,
        stdio: ["ignore", "ignore", "pipe"],
      },
    );
    const running: RunningConnector = {
      process: child,
      metricsPort,
      startedAt: Date.now(),
      reason: "unknown",
      wasReady: false,
      readyChecks: 0,
    };
    this.#child = running;
    child.stderr?.on("data", (chunk: Buffer) => {
      process.stderr.write(chunk);
      const text = chunk.toString();
      running.reason =
        connectorFailures.find(([, pattern]) => pattern.test(text))?.[0] ?? running.reason;
    });
    // One that was stopped here is not `#child` any more, and its end is no news.
    let unexpected = false;
    const exited = () => {
      if (this.#child !== running) return;
      this.#child = undefined;
      unexpected = true;
    };
    let startError: string | null = null;
    child.once("exit", exited);
    child.once("error", (error) => {
      running.reason = "not-started";
      startError = errorCode(error);
      exited();
    });
    // After its last words, which can come later than its exit.
    child.once("close", (code, signal) => {
      if (unexpected)
        this.#ended({ reason: running.reason, code: startError ?? code, signal }, running);
    });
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
  const code = error instanceof Error && "code" in error ? error.code : null;
  return typeof code === "string" ? code : null;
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
