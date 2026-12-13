/**
 * Supervises the plugin host: one plain `workerd serve` child the Home starts when a request needs
 * it, restarts when it fails, and stops when nothing needs it. Its policies are the plugin
 * engine's (`PluginService`), so both children behave alike: three failures in a row, or one
 * SIGKILL that may have been the kernel's memory killer, leave it unavailable rather than put the
 * Home back under the same pressure.
 */
import { randomBytes, randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { hostWorkerArtifact } from "@opensteer/plugin-host/worker-artifact";
import {
  replacePrivateFileAtomically,
  securePrivateDirectory,
} from "@opensteer/shared/atomicPrivateFile";
import { engineProcessMachineId, engineProcessNamespace } from "../engine-process.js";
import {
  pluginEngineUnavailableReason,
  type PluginEngineUnavailability,
} from "../engine-resources.js";
import { firstToGoUnderMemoryPressure, memoryKills } from "../memory-pressure.js";
import {
  startHostCapabilityServer,
  type HostCapabilityHandlers,
  type HostCapabilityServer,
  type HostCapabilityServerOptions,
} from "./host-capabilities.js";
import { hostConfig, hostSecretVariables } from "./host-config.js";
import { PluginHostError, hostInterrupted } from "./host-error.js";
import {
  launchWorkerd,
  stopHostTree,
  waitForHost,
  HostLaunchError,
  type HostChild,
  type HostExit,
  type HostLauncher,
} from "./host-launch.js";
import { HostDirectory, type HostProcessRecord } from "./host-ownership.js";

export type PluginHostState = {
  /** `idle`: not running; the next request starts it. */
  readonly status: "idle" | "starting" | "ready" | "restarting" | "unavailable";
  readonly generation: number;
  readonly pid?: number;
  readonly reason?: string;
  readonly unavailable?: Omit<PluginEngineUnavailability, "detail">;
  /** The host stopped answering, so the watchdog killed it. */
  readonly unresponsive?: Stall;
};

/** When a host the watchdog killed stopped answering, as far as the Home can tell. */
export interface Stall {
  /** When the first of the probes it missed began (epoch ms): it was stalled by then. */
  readonly since: number;
  /** The Home's requests that could have stalled it: those it held then, and those it left
   * unanswered after the host last answered a probe. Plugin code the host said may run on outside
   * any request counts as one more. A plugin's wake is the only cause the Home can name when it
   * was the only one. */
  readonly requests: number;
}

/** One request's hold on the running host. Released, it lets the host stop when idle. */
export interface HostLease {
  readonly url: string;
  /** The bearer the host requires from the Home. */
  readonly token: string;
  /** Aborted, with an `interrupted` error, when this host process ends under the request. */
  readonly lost: AbortSignal;
  /** After a broken connection, hold new leases until the host answers or exits. */
  check(signal?: AbortSignal): Promise<void>;
  /** The host answered the request: it was not what stalled the host. */
  answered(): void;
  /** The host said plugin code may run on in it outside any request (`headers.lingering`), or
   * gave this request no answer in time: stop the host once nothing is in flight. */
  codeLingers(): void;
  release(): void;
}

export interface PluginHostProcessOptions {
  /** The Home's data directory; the host keeps everything under `plugins/host` in it. */
  readonly dataDirectory: string;
  /** The host's derived handle key, or a random key for a disposable draft. */
  readonly credentialKey: Uint8Array;
  /** The npm registry builds resolve dependencies from; the public one when empty. */
  readonly npmRegistry?: string;
  readonly offline?: boolean;
  readonly invocations: HostCapabilityServerOptions["invocations"];
  readonly handlers: HostCapabilityHandlers;
  /** The directory with the worker's modules; beside the Home's own module by default. */
  readonly artifact?: string;
  /** Quiet time after which a host with nothing to do is stopped. Default five minutes. */
  readonly idleMs?: number;
  /** Keep a quiet host for a wake within this window. Default two minutes. */
  readonly keepForMs?: number;
  /** When any plugin's mirrored wake is next due (epoch ms), or null when none is. */
  readonly nextWakeAt?: () => number | null;
  /** How long to wait for another Home to release the directory before refusing to start. */
  readonly directoryWaitMs?: number;
  /** How long one health probe may wait; four unanswered probes kill the host. Default 15 s. */
  readonly probeMs?: number;
  readonly onState?: (state: PluginHostState) => void;
  /** A capability handler's failure, which the plugin hears of only as a refusal. */
  readonly onCapabilityError?: (path: string, error: unknown) => void;
  readonly launcher?: HostLauncher;
  readonly unavailableReason?: () => Promise<PluginEngineUnavailability | undefined>;
  readonly binary?: () => string;
}

const idleCheckMs = 60_000;
/** A mirrored wake due sooner than this keeps the host running. */
const keepForMs = 120_000;
/** Health probes a host may miss in a row before the watchdog kills it. */
const missedProbes = 4;
const stopGraceMs = 10_000;

/** Where the worker's modules are: the package's build output from source, else beside the Home. */
export function pluginHostArtifact(from: string = import.meta.url): string {
  if (/\.[cm]?ts$/u.test(new URL(from).pathname)) return dirname(hostWorkerArtifact().module);
  return fileURLToPath(new URL("./plugin-host/", from));
}

const workerdBinary = () =>
  (createRequire(import.meta.url)("workerd") as { default: string }).default;

/** workerd's environment: its secrets, plus what Windows needs to open sockets at all. */
function hostEnvironment(secrets: Record<keyof typeof hostSecretVariables, string>) {
  const env: NodeJS.ProcessEnv = {};
  for (const name of Object.keys(hostSecretVariables) as (keyof typeof hostSecretVariables)[])
    env[hostSecretVariables[name]] = secrets[name];
  if (process.platform === "win32")
    for (const name of ["SystemRoot", "windir"])
      if (process.env[name]) env[name] = process.env[name];
  return env;
}

interface Running {
  readonly child: HostChild;
  readonly token: string;
  readonly server: HostCapabilityServer;
  readonly leases: Set<AbortController>;
  readonly healthySince: number;
  readonly killsBefore: number | undefined;
  /** Requests released unanswered since the host last answered a probe. */
  released: number;
  /** Since when plugin code may run on here outside any request (epoch ms). Only stopping the
   * process ends it. */
  lingeringSince?: number;
  checking?: Promise<void>;
  watchdog?: NodeJS.Timeout;
  unresponsive?: Stall;
}

/** Cancelling one waiter leaves the shared start, stop or health check running. */
async function waitFor(work: Promise<void>, signal?: AbortSignal) {
  if (!signal) return work;
  signal.throwIfAborted();
  const cancelled = Promise.withResolvers<never>();
  const abort = () => cancelled.reject(signal.reason);
  signal.addEventListener("abort", abort, { once: true });
  try {
    await Promise.race([work, cancelled.promise]);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

export class PluginHostProcess {
  readonly #options: PluginHostProcessOptions;
  readonly #directory: string;
  readonly #ownership: HostDirectory;
  readonly #credentialSecret: string;
  readonly #idleMs: number;
  #state: PluginHostState = { status: "idle", generation: 0 };
  #changed = Promise.withResolvers<void>();
  #running: Running | undefined;
  #record: HostProcessRecord | null = null;
  #starting: Promise<void> | undefined;
  #stopping: Promise<void> | undefined;
  #idleStop: HostChild | undefined;
  #cleaning: Promise<void> = Promise.resolve();
  #resources: Promise<void> | undefined;
  #restart: ReturnType<typeof setTimeout> | undefined;
  #idleCheck: ReturnType<typeof setInterval> | undefined;
  #failures = 0;
  #capabilityCalls = 0;
  #lastActivity = Date.now();
  readonly #closed = new AbortController();
  #namespace: Promise<string | null> | undefined;
  #machineId: Promise<string | null> | undefined;

  constructor(options: PluginHostProcessOptions) {
    this.#options = options;
    this.#directory = join(options.dataDirectory, "plugins", "host");
    this.#ownership = new HostDirectory(this.#directory);
    this.#idleMs = options.idleMs ?? 300_000;
    if (options.credentialKey.length !== 32) throw new Error("Invalid plugin host credential key");
    this.#credentialSecret = Buffer.from(options.credentialKey).toString("hex");
  }

  /** The host's own directory: `<data>/plugins/host`. */
  get directory(): string {
    return this.#directory;
  }

  get #probeMs() {
    return this.#options.probeMs ?? 15_000;
  }

  state(): PluginHostState {
    return { ...this.#state };
  }

  /** Resolves once an exited host's process tree is gone. */
  waitForCleanup(): Promise<void> {
    return this.#cleaning;
  }

  /** Begins supervising. Nothing starts until a request needs the host. */
  start(): void {
    this.#closed.signal.throwIfAborted();
    this.#idleCheck ??= setInterval(() => {
      if (this.#state.status === "ready") void this.stopIfIdle().catch(() => {});
    }, idleCheckMs).unref();
  }

  /** The running host for one request, started first when it is not running. */
  async lease(signal?: AbortSignal): Promise<HostLease> {
    const until = signal ? AbortSignal.any([signal, this.#closed.signal]) : this.#closed.signal;
    for (;;) {
      until.throwIfAborted();
      const running = this.#running;
      const pending = this.#stopping ?? running?.checking;
      if (pending) {
        await waitFor(pending, until);
        continue;
      }
      if (this.#state.status === "ready" && running) {
        const since = running.lingeringSince;
        if (since === undefined || Date.now() - since < this.#idleMs) return this.#lease(running);
        // Plugin code has run on here for a whole idle period without a moment when nothing was in
        // flight. Take no new work, so that what is in flight ends by its deadlines and it stops.
        void this.stopIfIdle().catch(() => {});
        if (!this.#stopping) await waitFor(this.#changed.promise, until);
        continue;
      }
      if (this.#state.status === "unavailable")
        throw new PluginHostError(
          "not-started",
          this.#state.reason ?? "The plugin host is unavailable",
        );
      const waiting =
        this.#state.status === "restarting" ? this.#changed.promise : this.#launchOnce();
      await waitFor(waiting, until);
    }
  }

  /**
   * Stops the host when nothing needs it: no request or capability call in flight, `idleMs`
   * since the last activity, and no plugin's wake due within two minutes. Where plugin code may
   * run on outside any request, nothing in flight is enough: then it is called as soon as the last
   * request or capability call ends, and once that has not happened for `idleMs` the host takes
   * no new request until it has stopped (`lease`). Resolves true when the host is not running
   * afterwards.
   */
  async stopIfIdle(): Promise<boolean> {
    const running = this.#running;
    if (this.#state.status === "idle") return true;
    if (!running || this.#state.status !== "ready" || this.#stopping || !this.#quiet(running))
      return false;
    this.#idleStop = running.child;
    const stopping = this.#stop(running).finally(() => {
      this.#stopping = undefined;
    });
    this.#stopping = stopping;
    await stopping;
    return true;
  }

  /** Stops the host for good, and lets another Home take its directory. */
  async close(): Promise<void> {
    this.#closed.abort(new PluginHostError("not-started", "The plugin host is closed"));
    if (this.#restart) clearTimeout(this.#restart);
    if (this.#idleCheck) clearInterval(this.#idleCheck);
    await this.#starting?.catch(() => {});
    await this.#stopping;
    const running = this.#running;
    if (running) await this.#stop(running);
    await this.#cleaning;
    this.#ownership.release();
    this.#set({ status: "idle", generation: this.#state.generation });
  }

  #set(state: PluginHostState) {
    this.#state = state;
    this.#options.onState?.(this.state());
    const changed = this.#changed;
    this.#changed = Promise.withResolvers<void>();
    changed.resolve();
  }

  #touch() {
    this.#lastActivity = Date.now();
  }

  /** A request or capability call ended: a host with code lingering stops if nothing else runs. */
  #settled(running: Running | undefined) {
    if (running?.lingeringSince !== undefined && this.#running === running)
      void this.stopIfIdle().catch(() => {});
  }

  #quiet(running: Running) {
    if (running.leases.size > 0 || this.#capabilityCalls > 0) return false;
    if (running.lingeringSince !== undefined) return true;
    if (Date.now() - this.#lastActivity < this.#idleMs) return false;
    const wake = this.#options.nextWakeAt?.() ?? null;
    return wake === null || wake - Date.now() >= (this.#options.keepForMs ?? keepForMs);
  }

  #lease(running: Running): HostLease {
    const lost = new AbortController();
    running.leases.add(lost);
    this.#touch();
    let released = false;
    let answered = false;
    return {
      url: running.child.url,
      token: running.token,
      lost: lost.signal,
      check: (signal) => waitFor(this.#check(running), signal),
      answered: () => {
        answered = true;
      },
      codeLingers: () => {
        running.lingeringSince ??= Date.now();
      },
      release: () => {
        if (released) return;
        released = true;
        running.leases.delete(lost);
        if (!answered) running.released++;
        this.#touch();
        this.#settled(running);
      },
    };
  }

  // The kernel can still complete a TCP handshake for a dying process after
  // closing one of its sockets. Only a reply proves it can serve a new call,
  // and only the child's exit proves it is gone.
  #check(running: Running) {
    if (this.#running !== running || this.#closed.signal.aborted) return Promise.resolve();
    if (running.checking) return running.checking;
    // A liveness probe is not activity and must not keep an idle child alive.
    const probe = new AbortController();
    running.leases.add(probe);
    running.checking = this.#probe(running, probe.signal).finally(() => {
      delete running.checking;
      running.leases.delete(probe);
      this.#settled(running);
    });
    return running.checking;
  }

  async #probe(running: Running, exited: AbortSignal) {
    // A busy host can miss several probes. Require four in a row without a
    // reply, and discard the evidence if the Home's own timer ran late.
    const probeMs = this.#probeMs;
    // The probe's own lease is not a request.
    const stall = {
      since: Date.now(),
      requests:
        running.leases.size - 1 + running.released + (running.lingeringSince === undefined ? 0 : 1),
    };
    for (let missed = 0; missed < missedProbes; missed++) {
      const started = performance.now();
      const deadline = AbortSignal.timeout(probeMs);
      const until = AbortSignal.any([exited, this.#closed.signal, deadline]);
      try {
        if (await waitForHost(running.child.url, running.token, until))
          running.lingeringSince ??= Date.now();
        running.released = 0;
        return;
      } catch (cause) {
        if (exited.aborted || this.#running !== running || this.#stopping) return;
        this.#closed.signal.throwIfAborted();
        if (!deadline.aborted || performance.now() - started > probeMs + 1_000)
          throw new PluginHostError(
            "not-started",
            "The plugin host did not answer its health check",
            { cause },
          );
      }
    }
    // A synchronous loop blocks every isolate, including health.
    // Wait for proof of exit before the replacement can acquire the store.
    running.unresponsive = stall;
    running.child.kill("SIGKILL");
    await running.child.exited;
  }

  async #stop(running: Running) {
    running.child.kill("SIGTERM");
    const overdue = Promise.withResolvers<void>();
    const timer = setTimeout(overdue.resolve, stopGraceMs).unref();
    const exited = await Promise.race([running.child.exited, overdue.promise]);
    clearTimeout(timer);
    if (!exited) await stopHostTree(running.child.pid);
    await running.child.exited;
    await this.#cleaning;
  }

  #launchOnce(): Promise<void> {
    this.#starting ??= this.#launch()
      .catch((error: unknown) => {
        // Directory or capability-server setup can fail before a child exists.
        // A restart must still wake its waiters and advance the failure budget.
        if (
          this.#state.status === "starting" ||
          (this.#state.status === "restarting" && !this.#restart)
        )
          this.#failed(this.#state.generation, undefined, undefined, false, false);
        throw error;
      })
      .finally(() => {
        this.#starting = undefined;
      });
    return this.#starting;
  }

  async #checkResources() {
    this.#resources ??= (this.#options.unavailableReason ?? pluginEngineUnavailableReason)().then(
      (reason) => {
        if (!reason) return;
        const { detail, ...unavailable } = reason;
        this.#set({
          status: "unavailable",
          generation: this.#state.generation,
          reason: detail,
          unavailable,
        });
      },
    );
    await this.#resources;
    if (this.#state.status === "unavailable")
      throw new PluginHostError("not-started", this.#state.reason ?? "Plugins are unavailable");
  }

  async #launch(): Promise<void> {
    await this.#cleaning;
    await this.#checkResources();
    this.#closed.signal.throwIfAborted();
    if (!(await this.#ownership.hold(this.#options.directoryWaitMs ?? 10_000)))
      throw new PluginHostError(
        "not-started",
        "Another Home is running the plugin host for this data directory",
      );
    const [namespace, machineId] = await Promise.all([
      (this.#namespace ??= engineProcessNamespace()),
      (this.#machineId ??= engineProcessMachineId()),
    ]);
    await this.#ownership.clearOrphan(namespace, machineId);
    const generation = this.#state.generation + 1;
    this.#set({ status: "starting", generation });
    const token = randomBytes(32).toString("hex");
    const homeToken = randomBytes(32).toString("hex");
    const server = await startHostCapabilityServer({
      token: homeToken,
      invocations: this.#options.invocations,
      handlers: this.#options.handlers,
      onCall: () => {
        this.#capabilityCalls += 1;
        this.#touch();
        return () => {
          this.#capabilityCalls -= 1;
          this.#touch();
          this.#settled(this.#running);
        };
      },
      ...(this.#options.onCapabilityError ? { onError: this.#options.onCapabilityError } : {}),
    });
    const objects = join(this.#directory, "objects");
    const builds = join(this.#directory, "builds");
    const config = join(this.#directory, "config.capnp");
    let killsBefore: number | undefined;
    let child: HostChild;
    try {
      await Promise.all([objects, builds].map((path) => securePrivateDirectory(path)));
      await replacePrivateFileAtomically(
        config,
        hostConfig({
          objects,
          builds,
          homePort: server.port,
          npmRegistry: this.#options.npmRegistry ?? "",
          offline: this.#options.offline === true,
        }),
      );
      child = await (this.#options.launcher ?? launchWorkerd)({
        binary: (this.#options.binary ?? workerdBinary)(),
        config,
        artifact: this.#options.artifact ?? pluginHostArtifact(),
        cwd: this.#directory,
        env: hostEnvironment({
          HOST_TOKEN: token,
          HOME_TOKEN: homeToken,
          CREDENTIAL_SECRET: this.#credentialSecret,
        }),
        token,
        onSpawn: async (pid) => {
          // Plugin code that outgrows the Home's memory limit ends the host, not the Home.
          firstToGoUnderMemoryPressure(pid);
          killsBefore = memoryKills();
          this.#record = namespace
            ? {
                namespace,
                pid,
                launchId: randomUUID(),
                config,
                ...(machineId ? { machineId } : {}),
              }
            : null;
          if (this.#record) await this.#ownership.record(this.#record);
        },
      });
    } catch (error) {
      await server.close();
      this.#record = null;
      await this.#ownership.forget();
      const exit = error instanceof HostLaunchError ? error.exit : undefined;
      this.#failed(generation, exit, killsBefore, false, false);
      throw new PluginHostError(
        "not-started",
        error instanceof Error ? error.message : "The plugin host could not start",
        { cause: error },
      );
    }
    const running: Running = {
      child,
      token,
      server,
      leases: new Set(),
      healthySince: Date.now(),
      killsBefore,
      released: 0,
    };
    this.#running = running;
    // A synchronous loop can wedge workerd while no Home request is waiting on it.
    running.watchdog = setInterval(() => {
      if (!this.#stopping) void this.#check(running).catch(() => {});
    }, this.#probeMs).unref();
    void child.exited.then((exit) => this.#exited(running, generation, exit));
    if (this.#closed.signal.aborted) {
      await this.#stop(running);
      throw new PluginHostError("not-started", "The plugin host is closed");
    }
    this.#touch();
    this.#set({ status: "ready", generation, pid: child.pid });
  }

  #exited(running: Running, generation: number, exit: HostExit) {
    clearInterval(running.watchdog);
    if (this.#running === running) this.#running = undefined;
    const record = this.#record;
    this.#record = null;
    const killed = exit.signal === "SIGKILL";
    const idle = this.#idleStop === running.child;
    if (idle) this.#idleStop = undefined;
    const error = hostInterrupted("The plugin host stopped before it answered.");
    for (const lease of running.leases) lease.abort(error);
    running.leases.clear();
    // A normal supervisor exit already proves the tree drained. If the
    // supervisor itself died, verify ownership before signalling any PID.
    this.#cleaning = Promise.all([
      exit.signal && record
        ? this.#ownership.clearOrphan(record.namespace, record.machineId ?? null)
        : this.#ownership.forget(),
      running.server.close(),
    ]).then(
      () => {},
      () => {},
    );
    if (this.#closed.signal.aborted) return;
    // A host that outlived a whole watchdog cycle did not fail at its start.
    const healthy = Date.now() - running.healthySince >= missedProbes * this.#probeMs;
    if (idle || this.#stopping) {
      if (healthy) this.#failures = 0;
      this.#set({ status: "idle", generation });
      return;
    }
    this.#failed(
      generation,
      running.unresponsive ? undefined : exit,
      running.killsBefore,
      killed && !running.unresponsive,
      healthy,
      running.unresponsive,
    );
  }

  /** A launch or a running host failed: retry with backoff, or give up. */
  #failed(
    generation: number,
    exit: HostExit | undefined,
    killsBefore: number | undefined,
    killedRunning: boolean,
    healthy: boolean,
    unresponsive?: Stall,
  ) {
    if (this.#closed.signal.aborted) return;
    const flag = unresponsive ? { unresponsive } : {};
    // A SIGKILL may be an OOM kill: with no proof of headroom, another start can put the whole
    // Home back under the same pressure. It is said to be memory only on the kernel's own record.
    if (killedRunning || exit?.signal === "SIGKILL") {
      const after = memoryKills();
      const outOfMemory = killsBefore !== undefined && after !== undefined && after > killsBefore;
      this.#set({
        status: "unavailable",
        generation,
        reason: outOfMemory
          ? "The plugin host ran out of memory and was killed."
          : "The plugin host was killed.",
      });
      return;
    }
    this.#failures = healthy ? 1 : this.#failures + 1;
    if (this.#failures >= 3) {
      this.#set({
        status: "unavailable",
        generation,
        reason: "The plugin host repeatedly stopped",
        ...flag,
      });
      return;
    }
    this.#set({ status: "restarting", generation, reason: "The plugin host stopped", ...flag });
    this.#restart = setTimeout(
      () => {
        this.#restart = undefined;
        void this.#launchOnce().catch(() => {});
      },
      250 * 2 ** (this.#failures - 1),
    );
  }
}
