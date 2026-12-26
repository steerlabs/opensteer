import { programEnvironment, spawnSupervised, type SupervisedProcess } from "@opensteer/harness";
import { hostCommandPlatform, planShellLaunch } from "@opensteer/shared/command";
import { createHash } from "node:crypto";
import { cp, lstat, mkdir, mkdtemp, readdir, rename, rm } from "node:fs/promises";
import { connect, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  appServerPreparationTimeoutMs,
  appServerPreparedStartTimeoutMs,
  type AppRuntimeSpec,
} from "@opensteer/protocol";
import type { HarnessProcessLaunchWrapper } from "@opensteer/harness";
import { KeyedMutationQueue } from "@opensteer/shared/mutationQueue";
import { withTimeout } from "@opensteer/shared/withTimeout";
import { removePluginData } from "@opensteer/shared/privateFiles";
import type { ProgramLaunchPlanner } from "../agent/script-executor.js";
import type { TerminationProof } from "../runtime/execution-containment.js";

interface Server {
  spec: AppRuntimeSpec;
  readonly executionId: string;
  readonly child: SupervisedProcess;
  readonly closed: Promise<void>;
  readonly cleaned: Promise<void>;
  readonly finishCleanup: () => void;
  readonly abort: AbortController;
  readonly launchDirectory: string;
  readonly releaseRoot: (() => Promise<void>) | undefined;
  log: Buffer;
  dead: boolean;
}
export interface AppServerState {
  readonly appId: string;
  readonly version: number;
  readonly generation: number;
  readonly state: "running" | "stopped" | "failed";
  readonly error?: string;
}
export class AppServerError extends Error {
  readonly logTail: string;
  readonly reason: "port_in_use" | "termination_unknown" | "data_removal_failed" | undefined;
  constructor(message: string, logTail: string, reason?: AppServerError["reason"]) {
    super(message);
    this.logTail = logTail;
    this.reason = reason;
  }
}
interface Options {
  readonly resolveRoot: (
    spec: AppRuntimeSpec,
    signal: AbortSignal,
  ) => Promise<string | { readonly root: string; readonly remove: () => Promise<void> }>;
  readonly planLaunch: (
    executionId: string,
    launch: Parameters<ProgramLaunchPlanner>[0],
  ) => Promise<HarnessProcessLaunchWrapper>;
  readonly terminate: (
    executionId: string,
    stopEngine: () => Promise<unknown>,
  ) => Promise<TerminationProof>;
  readonly readyTimeoutMs?: number;
  readonly privateDirectory?: string;
  readonly pluginDataDirectory?: string;
}

/**
 * Supervises app servers on their Host-assigned fixed ports. Generations fence every
 * request: once a generation is stopped, no start at or below it runs again until the
 * Host connection that issued them ends.
 */
export class AppServerManager {
  readonly #options: Options;
  readonly #servers = new Map<string, Server>();
  readonly #queues = new KeyedMutationQueue();
  readonly #slots = new Set<string>();
  readonly #logs = new Map<string, string>();
  readonly #stopped = new Map<string, number>();
  readonly #starting = new Map<string, { generation: number; abort: AbortController }>();
  readonly #preparations = new Map<string, { generation: number; stop: () => Promise<void> }>();
  readonly #listeners = new Set<(state: AppServerState) => void>();
  #epoch = 0;
  constructor(options: Options) {
    this.#options = options;
  }

  /** Every change of actual state, including exits nobody asked for. */
  observe(listener: (state: AppServerState) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  /** Starts the exact spec, or returns its port if it already runs. */
  start(
    spec: AppRuntimeSpec,
    signal = AbortSignal.timeout(spec.prepare ? appServerPreparedStartTimeoutMs : 30_000),
  ): Promise<number> {
    const epoch = this.#epoch;
    try {
      this.#refuseStale(spec);
    } catch (error) {
      return Promise.reject(error);
    }
    const pending = { generation: spec.generation, abort: new AbortController() };
    const previous = this.#starting.get(spec.appId);
    if (!previous || previous.generation <= spec.generation)
      this.#starting.set(spec.appId, pending);
    const startSignal = AbortSignal.any([signal, pending.abort.signal]);
    return this.#queues
      .run(spec.appId, async () => {
        startSignal.throwIfAborted();
        if (epoch !== this.#epoch) throw new Error("App connection was lost");
        this.#refuseStale(spec);
        const current = this.#servers.get(spec.appId);
        if (current && current.spec.generation > spec.generation)
          throw new Error("A newer app generation replaced this start");
        if (
          current &&
          !current.dead &&
          !current.abort.signal.aborted &&
          sameRuntime(current.spec, spec)
        ) {
          current.spec = spec;
          this.#emit({ ...identity(spec), state: "running" });
          return spec.port;
        }
        return this.#launch(spec, startSignal, epoch, current);
      })
      .catch((error: unknown) => {
        if (
          !(error instanceof StaleStartError) &&
          !(error instanceof AppServerError && error.reason === "termination_unknown")
        )
          this.#emit({
            ...identity(spec),
            state: "failed",
            error: error instanceof Error ? error.message : "App server failed",
          });
        throw error;
      })
      .finally(() => {
        if (this.#starting.get(spec.appId) === pending) this.#starting.delete(spec.appId);
      });
  }

  /** The exact current spec is running; connecting never starts a server. */
  running(spec: AppRuntimeSpec): boolean {
    const server = this.#servers.get(spec.appId);
    return (
      !!server &&
      !server.dead &&
      !server.abort.signal.aborted &&
      server.spec.generation === spec.generation &&
      sameRuntime(server.spec, spec)
    );
  }

  logTail(appId: string): string {
    return this.#servers.get(appId)?.log.toString("utf8") ?? this.#logs.get(appId) ?? "";
  }

  exited(appId: string): Promise<void> {
    return withTimeout(this.#servers.get(appId)?.cleaned ?? Promise.resolve(), 5_000, {
      timeoutError: () => new Error("App server never exited"),
    });
  }

  /** Stops this app at or below `generation` and refuses any later start up to it. */
  stop(
    appId: string,
    generation: number,
    removePrepared = false,
    removeData = false,
  ): Promise<void> {
    this.#stopped.set(appId, Math.max(this.#stopped.get(appId) ?? 0, generation));
    // Abort readiness before joining the queue, so a pending start cannot hold Stop for 30 seconds.
    const pending = this.#starting.get(appId);
    if (pending && pending.generation <= generation)
      pending.abort.abort(new StaleStartError("App server stopped"));
    return this.#queues.run(appId, async () => {
      this.#logs.delete(appId);
      const preparation = this.#preparations.get(appId);
      if (preparation && preparation.generation <= generation) await preparation.stop();
      const server = this.#servers.get(appId);
      const newer =
        (server?.spec.generation ?? 0) > generation ||
        (this.#starting.get(appId)?.generation ?? 0) > generation;
      if (server && server.spec.generation <= generation) {
        await this.#stop(server);
        this.#emit({ appId, version: server.spec.version, generation, state: "stopped" });
      }
      if (removeData && newer)
        throw new AppServerError(
          "A newer server generation still owns this plugin data.",
          "",
          "data_removal_failed",
        );
      if (removeData) {
        try {
          if (!this.#options.pluginDataDirectory) throw new Error("Plugin data is unavailable");
          await removePluginData(this.#options.pluginDataDirectory, appId);
          await rm(join(this.#preparedRoot(), appId), { recursive: true, force: true });
        } catch {
          throw new AppServerError(
            "Could not remove this plugin's data or prepared server files.",
            "",
            "data_removal_failed",
          );
        }
      } else if (removePrepared && !newer) {
        await rm(join(this.#preparedRoot(), appId), { recursive: true, force: true });
      }
    });
  }

  /**
   * Makes manager entries match the Host's complete set: absent and stopped apps stop
   * first, then each desired running app gets one start attempt. Rejects only when a
   * stop could not prove its process tree gone.
   */
  async sync(
    apps: ReadonlyArray<{
      readonly spec: AppRuntimeSpec;
      readonly desiredState: "running" | "stopped";
    }>,
    signal: AbortSignal,
  ): Promise<void> {
    const wanted = new Map(apps.map((app) => [app.spec.appId, app]));
    const stops: Promise<void>[] = [];
    for (const appId of new Set([
      ...this.#servers.keys(),
      ...this.#starting.keys(),
      ...this.#preparations.keys(),
    ])) {
      const entry = Math.max(
        this.#servers.get(appId)?.spec.generation ?? 0,
        this.#starting.get(appId)?.generation ?? 0,
        this.#preparations.get(appId)?.generation ?? 0,
      );
      const app = wanted.get(appId);
      if (!app) stops.push(this.stop(appId, entry, true));
      else if (app.desiredState === "stopped") stops.push(this.stop(appId, app.spec.generation));
    }
    for (const app of apps)
      if (app.desiredState === "stopped" && !this.#servers.has(app.spec.appId))
        this.#stopped.set(
          app.spec.appId,
          Math.max(this.#stopped.get(app.spec.appId) ?? 0, app.spec.generation),
        );
    const stopped = await Promise.allSettled(stops);
    const failed = stopped.find((result) => result.status === "rejected");
    if (failed) throw failed.reason;
    const retained = await readdir(this.#preparedRoot()).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return [];
      throw error;
    });
    await Promise.all(
      retained
        .filter((appId) => !wanted.has(appId))
        .map((appId) => rm(join(this.#preparedRoot(), appId), { recursive: true, force: true })),
    );
    await Promise.allSettled(
      apps
        .filter((app) => app.desiredState === "running")
        .map((app) =>
          this.start(
            app.spec,
            AbortSignal.any([
              signal,
              AbortSignal.timeout(app.spec.prepare ? appServerPreparedStartTimeoutMs : 30_000),
            ]),
          ),
        ),
    );
  }

  /** The Host connection ended: stop everything and forget its generation fences. */
  async stopAll(): Promise<void> {
    this.#epoch++;
    this.#logs.clear();
    this.#stopped.clear();
    // Abort readiness before joining queues, so a disconnected start cannot run for 30 seconds.
    for (const pending of this.#starting.values())
      pending.abort.abort(new Error("App connection was lost"));
    for (const server of this.#servers.values())
      server.abort.abort(new Error("App connection was lost"));
    await Promise.all(
      [
        ...new Set([...this.#queues.keys(), ...this.#servers.keys(), ...this.#preparations.keys()]),
      ].map((appId) =>
        this.#queues.run(appId, async () => {
          await this.#preparations.get(appId)?.stop();
          const server = this.#servers.get(appId);
          if (server) await this.#stop(server);
        }),
      ),
    );
  }

  async #launch(
    spec: AppRuntimeSpec,
    signal: AbortSignal,
    epoch: number,
    previous: Server | undefined,
  ): Promise<number> {
    await this.#preparations.get(spec.appId)?.stop();
    // Resolve and check the identity-bound root even when replacing a live server.
    const source = await this.#options.resolveRoot(spec, signal);
    const folder = typeof source === "string" ? source : source.root;
    const releaseRoot = typeof source === "string" ? undefined : source.remove;
    let launched = false;
    let launchDirectory: string | undefined;
    try {
      if (previous) await this.#stop(previous);
      if (this.#slots.size >= 32) throw new Error("This Runner already has 32 app servers");
      this.#slots.add(spec.appId);
      // Never treat a foreign socket as this app, and never kill it. Nothing of this start has
      // run yet, so the Host may move the server to another port.
      if (await portInUse(spec.port, signal))
        throw new AppServerError(
          `Port ${spec.port} is in use on this computer.`,
          "",
          "port_in_use",
        );
      const environment = programEnvironment();
      environment.PORT = String(spec.port);
      environment.PLUGIN_ROOT = folder;
      if (this.#options.pluginDataDirectory) {
        const data = join(this.#options.pluginDataDirectory, spec.appId);
        await mkdir(data, { recursive: true, mode: 0o700 });
        environment.PLUGIN_DATA = data;
      }
      const executionId = `app:${spec.appId}:${spec.generation}`;
      const privateRoot =
        this.#options.privateDirectory ?? join(tmpdir(), "opensteer-app-launches");
      await mkdir(privateRoot, { recursive: true, mode: 0o700 });
      launchDirectory = await mkdtemp(join(privateRoot, "app-"));
      if (spec.snapshotDigest && spec.prepare) {
        const workingDirectory = launchDirectory;
        await this.#prepare(
          spec,
          spec.snapshotDigest,
          spec.prepare,
          folder,
          workingDirectory,
          signal,
          async () => {
            await rm(workingDirectory, { recursive: true, force: true });
            await releaseRoot?.();
          },
        );
      } else await rm(join(this.#preparedRoot(), spec.appId), { recursive: true, force: true });
      const wrap = await this.#options.planLaunch(executionId, {
        environment,
        privateDirectory: launchDirectory,
        workspacePath: folder,
      });
      signal.throwIfAborted();
      if (epoch !== this.#epoch) throw new Error("App connection was lost");
      const shell = planShellLaunch(spec.command, { environment, platform: hostCommandPlatform() });
      const launch = wrap({
        executable: shell.executable,
        args: shell.args,
        cwd: folder,
        environment,
      });
      const child = spawnSupervised({
        ...launch,
        output: "raw",
        stdin: "closed",
        ...(shell.windowsCommandLine ? { windowsCommandLine: shell.windowsCommandLine } : {}),
      });
      let finish!: () => void;
      const cleanup = Promise.withResolvers<void>();
      this.#logs.delete(spec.appId);
      const server: Server = {
        spec,
        executionId,
        child,
        launchDirectory,
        releaseRoot,
        abort: new AbortController(),
        log: Buffer.alloc(0),
        closed: new Promise((resolve) => {
          finish = resolve;
        }),
        cleaned: cleanup.promise,
        finishCleanup: cleanup.resolve,
        dead: false,
      };
      this.#servers.set(spec.appId, server);
      launched = true;
      const append = (chunk: Buffer) => {
        server.log = Buffer.from(Buffer.concat([server.log, chunk]).subarray(-16 * 1_024));
      };
      let ready = false;
      const exited = (error: Error) => {
        if (server.dead) return;
        const unexpected = !server.abort.signal.aborted;
        server.dead = true;
        server.abort.abort(error);
        void this.#queues
          .run(spec.appId, async () => {
            if (this.#servers.get(spec.appId) !== server) return;
            await this.#stop(server, unexpected);
            // A crash after readiness is reported here; a failed start reports itself.
            if (unexpected && ready)
              this.#emit({ ...identity(server.spec), state: "failed", error: error.message });
          })
          .catch((cleanupError: unknown) => {
            append(
              Buffer.from(
                cleanupError instanceof Error ? cleanupError.message : "App cleanup failed",
              ),
            );
          });
      };
      // The supervisor exits once nothing of the server's tree is left.
      const ended = child.exited.then(
        () => exited(new Error("App server exited")),
        (error: unknown) => {
          const failure = error instanceof Error ? error : new Error("App server failed");
          append(Buffer.from(failure.message));
          exited(failure);
        },
      );
      // A failed read ends the log, never the cleanup that waits on it.
      const read = (stream: AsyncIterable<Buffer>) =>
        drain(stream, append).catch((error: unknown) => {
          append(Buffer.from(error instanceof Error ? error.message : "App output was lost"));
        });
      void Promise.all([ended, read(child.stdout), read(child.stderr)]).then(() => finish());
      const readySignal = AbortSignal.any([
        signal,
        server.abort.signal,
        AbortSignal.timeout(this.#options.readyTimeoutMs ?? 28_000),
      ]);
      try {
        await waitForPort(spec.port, readySignal);
        if (server.dead) throw new Error("App server exited");
        ready = true;
        this.#emit({ ...identity(server.spec), state: "running" });
        return spec.port;
      } catch (error) {
        await this.#stop(server);
        if (signal.reason instanceof StaleStartError) throw signal.reason;
        throw new AppServerError(
          error instanceof Error ? error.message : "App server did not become ready",
          server.log.toString("utf8"),
        );
      }
    } finally {
      if (!this.#preparations.has(spec.appId)) {
        if (!launched) await releaseRoot?.();
        if (launchDirectory && this.#servers.get(spec.appId)?.launchDirectory !== launchDirectory)
          await rm(launchDirectory, { recursive: true, force: true });
        if (!this.#servers.has(spec.appId)) this.#slots.delete(spec.appId);
      }
    }
  }

  async #prepare(
    spec: AppRuntimeSpec,
    digest: string,
    command: string,
    folder: string,
    launchDirectory: string,
    signal: AbortSignal,
    discard: () => Promise<void>,
  ): Promise<void> {
    const key = createHash("sha256")
      .update(JSON.stringify([digest, command]))
      .digest("hex");
    const cache = join(this.#preparedRoot(), spec.appId);
    const prepared = join(cache, key);
    const copyOptions = { recursive: true, verbatimSymlinks: true } as const;
    const cached = await lstat(prepared).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return undefined;
    });
    signal.throwIfAborted();
    if (cached?.isDirectory()) {
      await rm(folder, { recursive: true, force: true });
      await cp(prepared, folder, copyOptions);
      await this.#prunePrepared(cache, key);
      return;
    }
    if (cached) throw new Error("Invalid prepared server cache directory");

    const environment = { ...programEnvironment(), PLUGIN_ROOT: folder };
    const executionId = `app:${spec.appId}:${spec.generation}:prepare`;
    const wrap = await this.#options.planLaunch(executionId, {
      environment,
      privateDirectory: launchDirectory,
      workspacePath: folder,
    });
    const shell = planShellLaunch(command, { environment, platform: hostCommandPlatform() });
    signal.throwIfAborted();
    const child = spawnSupervised({
      ...wrap(
        { executable: shell.executable, args: shell.args, cwd: folder, environment },
        "command",
      ),
      output: "raw",
      stdin: "closed",
      ...(shell.windowsCommandLine ? { windowsCommandLine: shell.windowsCommandLine } : {}),
    });
    let log: Buffer = Buffer.alloc(0);
    const append = (chunk: Buffer) => {
      log = Buffer.from(Buffer.concat([log, chunk]).subarray(-16 * 1_024));
    };
    const output = Promise.allSettled([drain(child.stdout, append), drain(child.stderr, append)]);
    let releaseAfterStop: (() => Promise<void>) | undefined;
    const stop = async () => {
      const proof = await this.#options
        .terminate(executionId, () => child.terminate(500))
        .catch(() => "unknown" as const);
      if (proof === "unknown")
        throw new AppServerError(
          "The computer could not confirm preparation ended",
          log.toString("utf8"),
          "termination_unknown",
        );
      await withTimeout(output, 5_000, {
        timeoutError: () =>
          new AppServerError(
            "Preparation output did not close",
            log.toString("utf8"),
            "termination_unknown",
          ),
      });
      if (releaseAfterStop) {
        await releaseAfterStop();
        this.#slots.delete(spec.appId);
      }
      this.#preparations.delete(spec.appId);
    };
    this.#preparations.set(spec.appId, { generation: spec.generation, stop });
    let failure: unknown;
    try {
      const { code } = await withTimeout(child.exited, appServerPreparationTimeoutMs, {
        signal,
        timeoutError: () => new Error("Server preparation timed out"),
      });
      if (code !== 0) throw new Error(`Server preparation exited with ${code ?? "a signal"}`);
    } catch (error) {
      failure = error;
    }
    try {
      await stop();
    } catch (error) {
      releaseAfterStop = discard;
      throw error;
    }
    signal.throwIfAborted();
    if (failure)
      throw new AppServerError(
        failure instanceof Error ? failure.message : "Server preparation failed",
        log.toString("utf8"),
      );
    await mkdir(cache, { recursive: true, mode: 0o700 });
    const staged = await mkdtemp(join(cache, ".stage-"));
    try {
      await cp(folder, staged, copyOptions);
      signal.throwIfAborted();
      await rename(staged, prepared);
    } finally {
      await rm(staged, { force: true, recursive: true });
    }
    await this.#prunePrepared(cache, key);
  }

  async #prunePrepared(cache: string, key: string) {
    for (const entry of await readdir(cache)) {
      if (entry !== key) await rm(join(cache, entry), { recursive: true, force: true });
    }
  }

  #preparedRoot() {
    return join(
      this.#options.privateDirectory ?? join(tmpdir(), "opensteer-app-launches"),
      "prepared",
    );
  }

  #refuseStale(spec: AppRuntimeSpec): void {
    if (spec.generation <= (this.#stopped.get(spec.appId) ?? 0))
      throw new StaleStartError("This app was stopped after the start was requested");
  }

  #emit(state: AppServerState): void {
    for (const listener of this.#listeners) listener(state);
  }

  async #stop(server: Server, retainLog = false): Promise<void> {
    server.abort.abort(new Error("App server stopped"));
    const proof = await this.#options.terminate(server.executionId, () =>
      server.child.terminate(500),
    );
    if (proof === "unknown")
      throw new AppServerError(
        `Cannot prove app server ${server.spec.appId} stopped; retry stopping it before restarting`,
        server.log.toString("utf8"),
        "termination_unknown",
      );
    await withTimeout(server.closed, 5_000, {
      timeoutError: () => new Error("App server did not stop"),
    });
    await rm(server.launchDirectory, { recursive: true, force: true });
    await server.releaseRoot?.();
    if (this.#servers.get(server.spec.appId) === server) {
      if (retainLog && server.log.length)
        this.#logs.set(server.spec.appId, server.log.toString("utf8"));
      this.#servers.delete(server.spec.appId);
      this.#slots.delete(server.spec.appId);
    }
    server.finishCleanup();
  }
}

/** A start superseded by Stop, Delete or a newer generation; it reports no failure. */
export class StaleStartError extends Error {}

function identity(spec: AppRuntimeSpec) {
  return { appId: spec.appId, version: spec.version, generation: spec.generation };
}

function sameRuntime(left: AppRuntimeSpec, right: AppRuntimeSpec): boolean {
  return (
    left.version === right.version &&
    left.port === right.port &&
    left.command === right.command &&
    left.prepare === right.prepare &&
    left.snapshotDigest === right.snapshotDigest &&
    left.targetRunnerId === right.targetRunnerId &&
    left.folder.computerId === right.folder.computerId &&
    left.folder.path === right.folder.path &&
    left.agentHome.path === right.agentHome.path
  );
}

async function drain(stream: AsyncIterable<Buffer>, append: (chunk: Buffer) => void) {
  for await (const chunk of stream) append(chunk);
}

/** Another program owns the port if it accepts loopback connections or holds the bind. */
async function portInUse(port: number, signal: AbortSignal): Promise<boolean> {
  if (await accepts(port, signal)) return true;
  const probe = createServer();
  return new Promise((resolve, reject) => {
    probe.once("error", (error: NodeJS.ErrnoException) =>
      error.code === "EADDRINUSE" || error.code === "EACCES" ? resolve(true) : reject(error),
    );
    probe.listen({ port, host: "127.0.0.1", exclusive: true }, () =>
      probe.close((error) => (error ? reject(error) : resolve(false))),
    );
  });
}

function accepts(port: number, signal: AbortSignal): Promise<boolean> {
  return new Promise<boolean>((resolve, reject) => {
    const socket = connect({ host: "127.0.0.1", port, signal });
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => (signal.aborted ? reject(signal.reason) : resolve(false)));
  });
}

async function waitForPort(port: number, signal: AbortSignal): Promise<void> {
  while (!(await accepts(port, signal))) await delay(25, undefined, { signal });
}
