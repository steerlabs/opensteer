import { spawn, type ChildProcess } from "node:child_process";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { join } from "node:path";
import { connectLivenessRefreshIntervalMilliseconds } from "@opensteer/control-plane-protocol";
import type { PersonalRemoteAccessService } from "./personal-remote-access-service.js";

/** How long a connector just started has to reach Cloudflare before it counts as offline. */
const connectorStartupMs = 30_000;

/** How long the same ending stays unsaid once told: one that keeps ending does so every minute. */
const sameEndingMs = 6 * 60 * 60_000;

/** How a connector ended by itself. Nothing it was given or printed is here: that can be secret. */
export interface ConnectorEnding {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly livedMs: number;
  /** Whether it ever reached Cloudflare. */
  readonly wasReady: boolean;
}

/** Where the Host image carries `cloudflared` (deploy/container/Containerfile). */
export const managedConnectorBinary = "/usr/local/bin/cloudflared";

/**
 * A Cloud Computer's connector: `cloudflared` for its Opensteer's Connect route, run beside the
 * Host the way the Mac app runs it beside a Mac's Host. The Host asks the Account for the tunnel
 * token with its own deployment credential (`ensureManagedConnect`), hands it to `cloudflared` in
 * a file only it can read (only in the child environment for sleeping Homes), points the tunnel at itself on loopback, and reports the connector's
 * liveness to the Account every minute. Closing it (a superseded Host, a Host shutting down)
 * stops `cloudflared` and removes the token for good; the Account deletes the tunnel itself when
 * Opensteer moves, so a connector that somehow outlived its Host reaches nothing.
 */
export class ManagedConnector {
  readonly #remoteAccess: Pick<
    PersonalRemoteAccessService,
    "ensureManagedConnect" | "publishManagedProjection"
  >;
  readonly #sleeping: boolean;
  #saved: string | undefined;
  #reopening = false;
  readonly #binaryPath: string;
  readonly #directory: string;
  readonly #localOrigin: string;
  readonly #spawn: typeof spawn;
  readonly #fetch: typeof globalThis.fetch;
  readonly #intervalMs: number;
  readonly #onEnded: (ending: ConnectorEnding) => void;
  readonly #onError: (error: unknown) => void;
  /** When each kind of ending was last told. */
  readonly #told = new Map<string, number>();
  #child:
    { readonly process: ChildProcess; readonly metricsPort: number; wasReady: boolean } | undefined;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #running: Promise<void> | undefined;
  #again = false;
  #offline = 0;
  readonly #closing = new AbortController();

  constructor(options: {
    readonly remoteAccess: Pick<
      PersonalRemoteAccessService,
      "ensureManagedConnect" | "publishManagedProjection"
    >;
    /** The Host's own private directory for the token; nothing else reads it. */
    readonly directory: string;
    /** The Host on loopback, inside the VM: the only target the Account's tunnel accepts. */
    readonly localOrigin: string;
    readonly sleeping?: boolean;
    readonly binaryPath?: string;
    readonly spawn?: typeof spawn;
    readonly fetch?: typeof globalThis.fetch;
    readonly intervalMs?: number;
    /** A connector ended by itself; the same ending is told once in six hours. */
    readonly onEnded: (ending: ConnectorEnding) => void;
    readonly onError: (error: unknown) => void;
  }) {
    this.#remoteAccess = options.remoteAccess;
    this.#sleeping = options.sleeping === true;
    this.#binaryPath = options.binaryPath ?? managedConnectorBinary;
    this.#directory = options.directory;
    this.#localOrigin = options.localOrigin;
    this.#spawn = options.spawn ?? spawn;
    this.#fetch = options.fetch ?? globalThis.fetch;
    this.#intervalMs = options.intervalMs ?? connectLivenessRefreshIntervalMilliseconds;
    this.#onEnded = options.onEnded;
    this.#onError = options.onError;
  }

  #published = false;
  get ready() {
    return (
      this.#published && !!this.#child?.wasReady && !this.#offline && !this.#closing.signal.aborted
    );
  }

  start(previous?: ManagedConnector): void {
    if (this.#closing.signal.aborted || this.#running || this.#timer) return;
    // Only the closed connector of this running Home can hand its route to the next one.
    if (this.#sleeping && previous && previous.#closing.signal.aborted && previous.#saved) {
      this.#saved = previous.#saved;
      previous.#saved = undefined;
      this.#reopening = true;
    }
    this.#schedule(0);
  }

  /** The Account has just linked this Home: the next step now, not at the next check. */
  linked(): void {
    if (this.#running) this.#again = true;
    else if (this.#timer) {
      clearTimeout(this.#timer);
      this.#schedule(0);
    }
  }

  /** Runs one step now: starts the connector when it is not running, then reports its liveness. */
  async tick(): Promise<void> {
    if (this.#closing.signal.aborted) return;
    let startedAt: number | undefined;
    if (!this.#child) {
      const credential =
        this.#reopening && this.#saved
          ? { tunnelToken: this.#saved }
          : await this.#remoteAccess.ensureManagedConnect(this.#localOrigin);
      // Not linked to its Account yet (a Cloud Computer before its claim): nothing to connect.
      if (!credential || this.#closing.signal.aborted) return;
      if (this.#sleeping) this.#saved = credential.tunnelToken;
      await this.#launch(credential.tunnelToken);
      this.#published = false;
      this.#offline = 0;
      startedAt = Date.now();
    }
    let ready = false;
    // A connector just started gets a while to reach Cloudflare before it is reported offline.
    for (;;) {
      const child = this.#child;
      ready = child ? await this.#ready(child.metricsPort) : false;
      if (child && ready) child.wasReady = true;
      if (ready || !child || this.#closing.signal.aborted) break;
      if (startedAt === undefined || Date.now() - startedAt > connectorStartupMs) break;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    if (this.#closing.signal.aborted) return;
    if (this.#reopening) {
      this.#reopening = false;
      if (!ready || !this.#child) {
        this.#saved = undefined;
        this.#onError(new Error("The saved route did not connect. Asking Account for a new one."));
        await this.#stop();
        this.#again = true;
        return;
      }
    }
    // A pause can outlast the tunnel token while the same Host keeps running.
    this.#offline = ready ? 0 : this.#offline + 1;
    if (this.#child && this.#offline >= 2) {
      await this.#stop();
      return this.tick();
    }
    await this.#remoteAccess.publishManagedProjection(ready ? "ready" : "offline");
    this.#published = ready;
  }

  async close(): Promise<void> {
    this.#closing.abort();
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = undefined;
    // A live sleeping connector may be publishing to an absent Account. Its child
    // is already known and tick cannot start another one after the abort.
    if (!this.#sleeping || !this.#child) await this.#running?.catch(() => undefined);
    await this.#stop();
  }

  #schedule(delayMs: number): void {
    this.#timer = setTimeout(() => {
      this.#timer = undefined;
      this.#running = this.tick()
        .catch((error: unknown) => this.#onError(error))
        .finally(() => {
          this.#running = undefined;
          if (!this.#closing.signal.aborted) this.#schedule(this.#again ? 0 : this.#intervalMs);
          this.#again = false;
        });
    }, delayMs);
    this.#timer.unref?.();
  }

  async #launch(tunnelToken: string): Promise<void> {
    await mkdir(this.#directory, { recursive: true, mode: 0o700 });
    const tokenFile = this.#tokenFile();
    if (!this.#sleeping) await writeFile(tokenFile, tunnelToken, { mode: 0o600 });
    const metricsPort = await freeLoopbackPort();
    const child = this.#spawn(
      this.#binaryPath,
      [
        "tunnel",
        "--no-autoupdate",
        // Within this time it tells Cloudflare that it goes. With none it can't, and for some
        // seconds requests still go to a connector that is no more, also once the next one is up.
        // The Host is stopping too; long-lived tunnel sockets cannot drain on their own.
        "--grace-period",
        "1s",
        "--loglevel",
        "warn",
        "--metrics",
        `127.0.0.1:${metricsPort}`,
        "run",
        ...(this.#sleeping ? [] : ["--token-file", tokenFile]),
      ],
      {
        cwd: this.#directory,
        env: {
          PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
          ...(this.#sleeping ? { TUNNEL_TOKEN: tunnelToken } : {}),
        },
        shell: false,
        stdio: ["ignore", "ignore", this.#sleeping ? "ignore" : "inherit"],
      },
    );
    const running = { process: child, metricsPort, wasReady: false };
    const startedAt = performance.now();
    this.#child = running;
    child.once("exit", (code, signal) => {
      // One that was stopped here is no longer `#child`, and its end is no news.
      if (this.#child !== running) return;
      this.#child = undefined;
      const livedMs = Math.round(performance.now() - startedAt);
      this.#ended({ code, signal, livedMs, wasReady: running.wasReady });
    });
    child.once("error", (error) => {
      if (this.#child === running) this.#child = undefined;
      this.#onError(error);
    });
  }

  #ended(ending: ConnectorEnding): void {
    const kind = [ending.code, ending.signal, ending.wasReady].join(" ");
    const now = performance.now();
    if (now - (this.#told.get(kind) ?? -Infinity) < sameEndingMs) return;
    this.#told.set(kind, now);
    this.#onEnded(ending);
  }

  async #ready(metricsPort: number): Promise<boolean> {
    try {
      const response = await this.#fetch(`http://127.0.0.1:${metricsPort}/ready`, {
        cache: "no-store",
        redirect: "error",
        signal: AbortSignal.any([this.#closing.signal, AbortSignal.timeout(5_000)]),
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
