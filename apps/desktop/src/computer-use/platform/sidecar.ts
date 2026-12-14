import { spawn as spawnProcess, type ChildProcess, type SpawnOptions } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { ComputerUseHelperFailure } from "../helper-client.js";
import type { PortableComputerUseStrategy } from "./strategy.js";

/** The driver's file name on each OS it runs on. */
export function portableComputerUseHelperName(platform: "win32" | "linux"): string {
  return platform === "win32" ? "opensteer-computer-use.exe" : "opensteer-computer-use";
}

/** `generated-native/<os>-<arch>`: the directory every Windows and Linux native build writes. */
export function portableComputerUseTarget(
  platform: "win32" | "linux",
  arch: string,
): string | null {
  const architecture = arch === "x64" ? "amd64" : arch === "arm64" ? "arm64" : null;
  if (architecture === null) return null;
  return `${platform === "win32" ? "windows" : "linux"}-${architecture}`;
}

export interface PortableComputerUseHelperLocation {
  readonly packaged: boolean;
  readonly executable: string;
  /** `release.json` beside a packaged driver, which pins its digest; none in development. */
  readonly releaseManifest: string | null;
}

/**
 * Where this build keeps its Windows or Linux driver.
 *
 * Packaged: `<resources>/computer-use/opensteer-computer-use[.exe]`, pinned by
 * the `release.json` beside it. Development: what `build:computer-use-helper`
 * wrote to `apps/desktop/generated-native/<os>-<arch>/`.
 */
export function portableComputerUseHelperLocation(input: {
  readonly platform: "win32" | "linux";
  readonly arch: string;
  readonly packaged: boolean;
  readonly resourcesPath: string | undefined;
  readonly developmentRoot: string;
}): PortableComputerUseHelperLocation | null {
  const paths = input.platform === "win32" ? path.win32 : path.posix;
  const name = portableComputerUseHelperName(input.platform);
  if (input.packaged) {
    if (!input.resourcesPath) return null;
    const directory = paths.join(input.resourcesPath, "computer-use");
    return {
      packaged: true,
      executable: paths.join(directory, name),
      releaseManifest: paths.join(directory, "release.json"),
    };
  }
  const target = portableComputerUseTarget(input.platform, input.arch);
  if (target === null) return null;
  return {
    packaged: false,
    executable: paths.join(
      input.developmentRoot,
      "apps",
      "desktop",
      "generated-native",
      target,
      name,
    ),
    releaseManifest: null,
  };
}

export type PortableComputerUseHelperResolution =
  | { readonly kind: "found"; readonly executable: string }
  | { readonly kind: "unavailable"; readonly reason: string };

export const portableComputerUseHelperNotBuilt =
  "The computer use driver is not built; run pnpm --filter @opensteer/desktop build:computer-use-helper.";
export const portableComputerUseHelperNotShipped =
  "This Opensteer build does not include computer use for this computer.";
export const portableComputerUseHelperChanged =
  "Opensteer's computer use driver does not match this build. Reinstall Opensteer.";

export interface PortableComputerUseHelperFiles {
  readonly isFile: (file: string) => Promise<boolean>;
  readonly read: (file: string) => Promise<Buffer>;
}

const nodeFiles: PortableComputerUseHelperFiles = {
  isFile: async (file) => {
    try {
      return (await stat(file)).isFile();
    } catch {
      return false;
    }
  },
  read: async (file) => await readFile(file),
};

/**
 * The driver this build may launch, or why there is none.
 *
 * A packaged driver must still have the digest its `release.json` pinned when
 * the release was staged, for this OS and CPU: a file swapped beside the app
 * is never launched. A development build launches whatever its own build
 * wrote. Neither case is a startup failure — a computer without the driver
 * simply has no computer use, and says why.
 */
export async function resolvePortableComputerUseHelper(
  location: PortableComputerUseHelperLocation | null,
  expected: { readonly platform: "win32" | "linux"; readonly arch: string },
  files: PortableComputerUseHelperFiles = nodeFiles,
): Promise<PortableComputerUseHelperResolution> {
  if (location === null)
    return { kind: "unavailable", reason: portableComputerUseHelperNotShipped };
  if (!(await files.isFile(location.executable)))
    return {
      kind: "unavailable",
      reason: location.packaged
        ? portableComputerUseHelperNotShipped
        : portableComputerUseHelperNotBuilt,
    };
  if (!location.packaged || location.releaseManifest === null)
    return { kind: "found", executable: location.executable };
  let manifest: unknown;
  try {
    manifest = JSON.parse((await files.read(location.releaseManifest)).toString("utf8"));
  } catch {
    return { kind: "unavailable", reason: portableComputerUseHelperChanged };
  }
  const architecture = expected.arch === "x64" ? "amd64" : expected.arch;
  if (
    typeof manifest !== "object" ||
    manifest === null ||
    (manifest as { schemaVersion?: unknown }).schemaVersion !== 1 ||
    (manifest as { operatingSystem?: unknown }).operatingSystem !== expected.platform ||
    (manifest as { architecture?: unknown }).architecture !== architecture
  )
    return { kind: "unavailable", reason: portableComputerUseHelperChanged };
  const pinned = (manifest as { binarySha256?: unknown }).binarySha256;
  if (typeof pinned !== "string" || !/^[a-f0-9]{64}$/u.test(pinned))
    return { kind: "unavailable", reason: portableComputerUseHelperChanged };
  const digest = createHash("sha256")
    .update(await files.read(location.executable))
    .digest("hex");
  if (digest !== pinned) return { kind: "unavailable", reason: portableComputerUseHelperChanged };
  return { kind: "found", executable: location.executable };
}

export type PortableComputerUseSidecarState =
  | { readonly state: "idle" }
  | { readonly state: "starting" }
  | { readonly state: "running"; readonly pid: number | undefined }
  | { readonly state: "restarting"; readonly attempt: number; readonly delayMs: number }
  | { readonly state: "unavailable"; readonly reason: string }
  | { readonly state: "stopped" };

type SpawnDriver = (
  command: string,
  args: readonly string[],
  options: SpawnOptions,
) => ChildProcess;

export interface PortableComputerUseSidecarOptions {
  readonly strategy: PortableComputerUseStrategy;
  /** The driver this build launches, resolved and verified each time it starts. */
  readonly resolve: () =>
    PortableComputerUseHelperResolution | Promise<PortableComputerUseHelperResolution>;
  readonly spawn?: SpawnDriver;
  readonly env?: NodeJS.ProcessEnv;
  readonly log?: (event: string, fields?: Readonly<Record<string, string>>) => void;
  /** How long after each unexpected exit the driver starts again; past the last, it stays down. */
  readonly restartDelaysMs?: readonly number[];
  /** A driver that ran this long before it stopped was stable: its next restart starts over. */
  readonly stableAfterMs?: number;
  /** How long stopping waits after asking the driver to end before it ends it outright. */
  readonly stopTimeoutMs?: number;
  readonly now?: () => number;
  /** Makes the place the endpoint lives; on Linux, the 0700 `$XDG_RUNTIME_DIR/opensteer`. */
  readonly prepareEndpoint?: (strategy: PortableComputerUseStrategy) => Promise<void>;
}

const defaultRestartDelaysMs = [500, 1_000, 2_000, 5_000, 10_000, 30_000] as const;
const defaultStableAfterMs = 60_000;
const defaultStopTimeoutMs = 1_500;
const keptStderrBytes = 2_048;

export const portableComputerUseDriverKeepsStopping =
  "Opensteer's computer use driver keeps stopping on this computer. Restart Opensteer to try again.";

/**
 * The Windows or Linux driver as a child of this desktop.
 *
 * It starts when real work first needs a driver nobody else is running, with
 * exactly `--endpoint <pipe or socket> --media-endpoint <pipe or socket>`, no
 * console window and no shell. If it stops on its own it starts again after
 * a growing delay; once it has failed every delay in a row it stays down and
 * says so, and the next request that needs it tries again. Quitting the
 * desktop ends it: politely first, then outright.
 */
export class PortableComputerUseSidecar {
  readonly #options: PortableComputerUseSidecarOptions;
  readonly #now: () => number;
  readonly #listeners = new Set<(state: PortableComputerUseSidecarState) => void>();
  #state: PortableComputerUseSidecarState = { state: "idle" };
  #child: ChildProcess | undefined;
  #starting: Promise<void> | undefined;
  #startedAt = 0;
  #failures = 0;
  #restartTimer: NodeJS.Timeout | undefined;
  #stopped = false;
  #stderr = "";

  constructor(options: PortableComputerUseSidecarOptions) {
    this.#options = options;
    this.#now = options.now ?? Date.now;
  }

  get state(): PortableComputerUseSidecarState {
    return this.#state;
  }

  /** Whether this desktop launched the driver that is running now. */
  get running(): boolean {
    return this.#child !== undefined && this.#child.exitCode === null && !this.#child.killed;
  }

  onStateChanged(listener: (state: PortableComputerUseSidecarState) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  /**
   * Launches the driver unless this desktop already runs it. Refuses, with the
   * person's sentence, a build that has no driver to launch.
   */
  async ensureStarted(): Promise<void> {
    if (this.#stopped)
      throw new ComputerUseHelperFailure("failed", "Computer use is shutting down.");
    if (this.running) return;
    if (this.#restartTimer) {
      // Somebody needs it now: the backoff gives way to them.
      clearTimeout(this.#restartTimer);
      this.#restartTimer = undefined;
    }
    this.#starting ??= this.#launch().finally(() => {
      this.#starting = undefined;
    });
    await this.#starting;
  }

  async stop(): Promise<void> {
    this.#stopped = true;
    if (this.#restartTimer) clearTimeout(this.#restartTimer);
    this.#restartTimer = undefined;
    await this.#starting?.catch(() => undefined);
    const child = this.#child;
    this.#setState({ state: "stopped" });
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
    child.kill();
    const timeoutMs = this.#options.stopTimeoutMs ?? defaultStopTimeoutMs;
    let timer: NodeJS.Timeout | undefined;
    const ended = await Promise.race([
      exited.then(() => true),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), timeoutMs);
        timer.unref?.();
      }),
    ]);
    if (timer) clearTimeout(timer);
    if (!ended) {
      child.kill("SIGKILL");
      this.#log("desktop.computer-use.driver-killed", {});
    }
  }

  async #launch(): Promise<void> {
    this.#setState({ state: "starting" });
    let resolution: PortableComputerUseHelperResolution;
    try {
      resolution = await this.#options.resolve();
    } catch (error) {
      resolution = {
        kind: "unavailable",
        reason: error instanceof Error ? error.message : portableComputerUseHelperNotShipped,
      };
    }
    if (this.#stopped)
      throw new ComputerUseHelperFailure("failed", "Computer use is shutting down.");
    if (resolution.kind === "unavailable") {
      this.#setState({ state: "unavailable", reason: resolution.reason });
      this.#log("desktop.computer-use.driver-unavailable", { reason: resolution.reason });
      throw new ComputerUseHelperFailure("unsupported", resolution.reason);
    }
    const strategy = this.#options.strategy;
    await (this.#options.prepareEndpoint ?? prepareEndpointDirectory)(strategy);
    const spawn = this.#options.spawn ?? spawnProcess;
    let child: ChildProcess;
    try {
      child = spawn(
        resolution.executable,
        ["--endpoint", strategy.endpoint, "--media-endpoint", strategy.mediaEndpoint],
        {
          env: this.#options.env ?? process.env,
          shell: false,
          detached: false,
          stdio: ["ignore", "ignore", "pipe"],
          windowsHide: true,
        },
      );
    } catch (error) {
      return this.#launchFailed(error);
    }
    this.#child = child;
    this.#stderr = "";
    child.stderr?.setEncoding?.("utf8");
    child.stderr?.on("data", (chunk: string | Buffer) => {
      this.#stderr = (this.#stderr + chunk.toString()).slice(-keptStderrBytes);
    });
    child.once("exit", (code, signal) => this.#exited(child, code, signal));
    await new Promise<void>((resolve, reject) => {
      const onSpawn = () => {
        child.off("error", onError);
        resolve();
      };
      const onError = (error: Error) => {
        child.off("spawn", onSpawn);
        if (this.#child === child) this.#child = undefined;
        try {
          this.#launchFailed(error);
        } catch (failure) {
          reject(failure);
        }
      };
      child.once("spawn", onSpawn);
      child.once("error", onError);
    });
    // Errors after a successful spawn are the exit's to report.
    child.on("error", () => undefined);
    this.#startedAt = this.#now();
    this.#setState({ state: "running", pid: child.pid });
    this.#log("desktop.computer-use.driver-started", { pid: String(child.pid ?? "") });
  }

  #launchFailed(error: unknown): never {
    const reason =
      error instanceof Error && "code" in error && error.code === "ENOENT"
        ? portableComputerUseHelperNotShipped
        : "Opensteer could not start its computer use driver on this computer.";
    this.#setState({ state: "unavailable", reason });
    this.#log("desktop.computer-use.driver-launch-failed", {
      message: error instanceof Error ? error.message.slice(0, 400) : String(error).slice(0, 400),
    });
    throw new ComputerUseHelperFailure("unsupported", reason, { cause: error });
  }

  #exited(child: ChildProcess, code: number | null, signal: NodeJS.Signals | null): void {
    if (this.#child !== child) return;
    this.#child = undefined;
    this.#log("desktop.computer-use.driver-exit", {
      code: code === null ? "" : String(code),
      signal: signal ?? "",
      ...(this.#stderr ? { stderr: this.#stderr.slice(-500) } : {}),
    });
    if (this.#stopped) return;
    if (this.#now() - this.#startedAt >= (this.#options.stableAfterMs ?? defaultStableAfterMs))
      this.#failures = 0;
    const delays = this.#options.restartDelaysMs ?? defaultRestartDelaysMs;
    const attempt = this.#failures;
    this.#failures += 1;
    const delayMs = delays[attempt];
    if (delayMs === undefined) {
      // Down until somebody asks again: then it starts from the first delay.
      this.#failures = 0;
      this.#setState({ state: "unavailable", reason: portableComputerUseDriverKeepsStopping });
      return;
    }
    this.#setState({ state: "restarting", attempt: attempt + 1, delayMs });
    this.#restartTimer = setTimeout(() => {
      this.#restartTimer = undefined;
      void this.ensureStarted().catch(() => undefined);
    }, delayMs);
    this.#restartTimer.unref?.();
  }

  #setState(state: PortableComputerUseSidecarState): void {
    this.#state = state;
    for (const listener of this.#listeners) listener(state);
  }

  #log(event: string, fields: Readonly<Record<string, string>>): void {
    this.#options.log?.(event, fields);
  }
}

/** A Unix socket's directory must exist before a driver can listen in it; a pipe needs none. */
async function prepareEndpointDirectory(strategy: PortableComputerUseStrategy): Promise<void> {
  if (strategy.platform !== "linux") return;
  await mkdir(path.dirname(strategy.endpoint), { recursive: true, mode: 0o700 });
}
