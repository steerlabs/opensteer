import { readBoundedText, readBoundedJson } from "@opensteer/shared/boundedJson";
import {
  compareEngineVersions as compareVersions,
  compareEngineRevisions as compareRevisionVersions,
} from "@opensteer/core";
import type { HarnessInstallState, HarnessInstallation } from "@opensteer/protocol";
import { readFile, realpath, stat } from "node:fs/promises";
import { basename, dirname, join, normalize, resolve, sep } from "node:path";
import { hostCommandPlatform, resolveCommand } from "@opensteer/shared/command";
import { mergeEnvironment, selectEnvironment } from "@opensteer/shared/userEnvironment";
import { meetsMinimumVersion } from "./installed-engine.js";
import { engineQuestion, spawnSupervised } from "./process-supervisor.js";

export type EnginePackageManager = "bun" | "homebrew" | "npm" | "pnpm" | "volta" | "yarn";

export interface InstalledEngineUpdateFacts {
  readonly executableName: string;
  /** The factory copy is immutable. PCC discovers user updates in ~/.local/bin. */
  readonly pccCommand?: "claude" | "codex";
  readonly minimumVersion: string;
  readonly packageName?: string;
  readonly version: {
    readonly args: readonly string[];
    readonly pattern: RegExp;
  };
  readonly native?: {
    /** Official vendor release endpoint. Plain text, or a JSON field when specified. */
    readonly release?: {
      readonly url:
        | string
        | ((
            environment: NodeJS.ProcessEnv,
            platform: NodeJS.Platform,
            signal: AbortSignal,
          ) => Promise<string>);
      readonly versionField?: string;
    };
    readonly realPathEndsWith?: string;
    readonly environmentVariables?: readonly string[];
    readonly executableBasename?: string;
    readonly launcherFile?: {
      readonly contains: readonly string[];
      readonly maxBytes: number;
    };
    readonly realPathIncludes?: readonly string[];
    readonly updateArgs: readonly string[];
  };
  readonly homebrew?: {
    readonly cask?: string;
    readonly formula?: string;
  };
  readonly updateEnvironment?: Readonly<Record<string, string>>;
  readonly latest?:
    | { readonly kind: "npm" }
    | {
        readonly channelEnvironment: string;
        readonly channels: Readonly<Record<string, string>>;
        readonly defaultChannel: string;
        readonly kind: "channel-manifest";
        readonly url: string;
        readonly versionField: string;
      };
  readonly comparison?: "dotted" | "revision";
}

export interface EngineUpdatePlan {
  /** Stable across releases, distinct for each CLI and package manager. Never sent over the wire. */
  readonly installationKey?: string;
  /** Only present when the command explicitly names the selected version. */
  readonly targetVersion?: string;
  readonly executable: string;
  readonly args: readonly string[];
  readonly environment: Readonly<Record<string, string>>;
  readonly serializationKey: string;
}

export interface EngineInstallPlan {
  readonly executable: string;
  readonly args: readonly string[];
  readonly environment: Readonly<Record<string, string>>;
  readonly manualCommand: string;
  readonly serializationKey: string;
}

export interface ResolvedEngineInstall {
  readonly descriptor: HarnessInstallState;
  readonly plan?: EngineInstallPlan;
}

export interface ResolvedEngineInstallation {
  readonly descriptor: HarnessInstallation;
  readonly plan?: EngineUpdatePlan;
  /** Why the package manager did not say whose this is: only the version is known. */
  readonly ownerError?: unknown;
}

interface CommandResult {
  readonly code: number | null;
  readonly stderr: string;
  readonly stdout: string;
}

export interface EngineVersionCache {
  get(key: string): string | undefined;
  set(key: string, version: string): void;
  delete?(key: string): void;
  clear?(): void;
}

export interface EngineInstallationResolverOptions {
  readonly environment?: NodeJS.ProcessEnv;
  readonly inspectionTimeoutMs?: number;
  readonly now?: () => number;
  readonly platform?: NodeJS.Platform;
  readonly versionCache?: EngineVersionCache;
  readonly run?: (
    executable: string,
    args: readonly string[],
    environment: Readonly<Record<string, string>>,
    signal: AbortSignal,
  ) => Promise<CommandResult>;
  readonly fetchJson?: (url: string, signal: AbortSignal) => Promise<unknown>;
}

interface CachedResolution {
  readonly expiresAt: number;
  readonly statKey: string | undefined;
  readonly value: ResolvedEngineInstallation;
}

interface ResolvedOwnership {
  readonly kind?: EnginePackageManager | "native";
  readonly plan?: EngineUpdatePlan;
  readonly detail?: string;
  readonly manualCommand?: string;
  readonly brewName?: string;
  readonly brewType?: "cask" | "formula";
  readonly manager?: string;
}

const unprovenOwnership: ResolvedOwnership = {
  detail:
    "Opensteer could not prove how this engine was installed. Update it with the tool that installed it.",
};
const hourMs = 60 * 60 * 1_000;
const maxInspectionBytes = 128 * 1_024;
const defaultInspectionTimeoutMs = 5_000;

/** Resolves only ownership the filesystem or package manager can prove. */
export class EngineInstallationResolver {
  readonly #cache = new Map<string, CachedResolution>();
  readonly #versionReads = new Map<string, Promise<string>>();
  readonly #versionMemoryCache = new Map<string, string>();
  readonly #versionKeysByExecutable = new Map<string, Set<string>>();
  readonly #versionCache: EngineVersionCache | undefined;
  readonly #environment: NodeJS.ProcessEnv;
  readonly #platform: NodeJS.Platform;
  readonly #inspectionTimeoutMs: number;
  readonly #now: () => number;
  readonly #run: NonNullable<EngineInstallationResolverOptions["run"]>;
  readonly #fetchJson: NonNullable<EngineInstallationResolverOptions["fetchJson"]>;

  constructor(options: EngineInstallationResolverOptions = {}) {
    this.#environment = options.environment ?? process.env;
    this.#platform = options.platform ?? process.platform;
    this.#inspectionTimeoutMs = options.inspectionTimeoutMs ?? defaultInspectionTimeoutMs;
    this.#now = options.now ?? Date.now;
    this.#versionCache = options.versionCache;
    this.#run = options.run ?? runSupervised;
    this.#fetchJson =
      options.fetchJson ??
      (async (url, signal) => {
        const response = await fetch(url, { headers: { accept: "application/json" }, signal });
        if (!response.ok) throw new Error(`Latest-version request failed (${response.status})`);
        return readBoundedJson(response, { maximumBytes: 128 * 1024, signal });
      });
  }

  invalidate(executable?: string): void {
    if (!executable) {
      this.#cache.clear();
      this.#versionReads.clear();
      this.#versionMemoryCache.clear();
      if (this.#versionCache?.clear) {
        this.#versionCache.clear();
      } else {
        for (const keys of this.#versionKeysByExecutable.values()) {
          for (const key of keys) this.#versionCache?.delete?.(key);
        }
      }
      this.#versionKeysByExecutable.clear();
    } else {
      this.#cache.delete(executable);
      const keys = this.#versionKeysByExecutable.get(executable);
      if (keys) {
        for (const key of keys) {
          this.#versionReads.delete(key);
          this.#versionMemoryCache.delete(key);
          this.#versionCache?.delete?.(key);
        }
        this.#versionKeysByExecutable.delete(executable);
      }
      for (const key of this.#versionMemoryCache.keys()) {
        if (key.startsWith(`${executable}:`)) {
          this.#versionReads.delete(key);
          this.#versionMemoryCache.delete(key);
          this.#versionCache?.delete?.(key);
        }
      }
    }
  }

  async resolve(
    visibleExecutable: string,
    facts: InstalledEngineUpdateFacts,
    scope: HarnessInstallation["scope"],
    signal?: AbortSignal,
    fresh = false,
  ): Promise<ResolvedEngineInstallation> {
    signal?.throwIfAborted();
    const executable = await realpath(visibleExecutable).catch(() => visibleExecutable);
    const statKey = await versionCacheKey(executable, facts.version.args);
    const cached = this.#cache.get(visibleExecutable);
    if (
      !fresh &&
      cached &&
      cached.expiresAt > this.#now() &&
      cached.statKey === statKey &&
      meetsMinimumVersion(cached.value.descriptor.version, facts.minimumVersion)
    )
      return cached.value;
    const version = await this.#readVersion(visibleExecutable, executable, facts, signal, fresh);
    // Who installed it is optional: a package manager too slow to say leaves the version known.
    let ownerError: unknown;
    const ownership = await this.#ownership(visibleExecutable, executable, facts, signal).catch(
      (error) => {
        if (signal?.aborted) throw error;
        ownerError = error;
        return unprovenOwnership;
      },
    );
    // So is the latest release: without it the person can still run the updater.
    const latestVersion = await this.#latest(ownership, facts, signal).catch((error) => {
      if (signal?.aborted) throw error;
      return null;
    });
    const belowMinimum = !meetsMinimumVersion(version, facts.minimumVersion);
    const hasNewer = latestVersion
      ? (facts.comparison === "revision" ? compareRevisionVersions : compareVersions)(
          version,
          latestVersion,
        ) < 0
      : false;
    const unsupportedRelease =
      belowMinimum && latestVersion && !meetsMinimumVersion(latestVersion, facts.minimumVersion);
    const update =
      !ownership.plan || unsupportedRelease
        ? "manual"
        : belowMinimum || hasNewer
          ? "available"
          : latestVersion
            ? "current"
            : "unknown";
    // Bind the version shown in settings to the command. Native installers and
    // Homebrew select their own target, so remain interactive only.
    const managedPackage =
      ownership.kind !== "native" && ownership.kind !== "homebrew" && facts.packageName;
    const target =
      managedPackage &&
      ownership.plan &&
      latestVersion &&
      /^\d+\.\d+\.\d+$/u.test(latestVersion) &&
      meetsMinimumVersion(latestVersion, facts.minimumVersion) &&
      (hasNewer || latestVersion === version)
        ? latestVersion
        : undefined;
    const plan = !unsupportedRelease &&
      ownership.plan && {
        ...ownership.plan,
        ...(managedPackage
          ? {
              installationKey: JSON.stringify([
                ownership.plan.serializationKey,
                managedPackage,
                visibleExecutable,
              ]),
            }
          : {}),
        ...(target
          ? {
              targetVersion: target,
              args: ownership.plan.args.map((arg) =>
                arg === managedPackage || arg === `${managedPackage}@latest`
                  ? `${managedPackage}@${target}`
                  : arg,
              ),
            }
          : {}),
      };
    const value: ResolvedEngineInstallation = {
      descriptor: {
        ...(unsupportedRelease
          ? {
              detail: `The latest release from this installer is ${latestVersion}. Opensteer requires ${facts.executableName} ${facts.minimumVersion} or later.`,
            }
          : ownership.detail
            ? { detail: ownership.detail }
            : {}),
        latestVersion,
        ...(ownership.manualCommand
          ? { manualCommand: ownership.manualCommand }
          : plan
            ? { manualCommand: renderCommand(plan.executable, plan.args) }
            : {}),
        scope,
        update,
        version,
      },
      ...(plan ? { plan } : {}),
      ...(ownerError ? { ownerError } : {}),
    };
    if (!belowMinimum && !ownerError)
      this.#cache.set(visibleExecutable, { expiresAt: this.#now() + hourMs, statKey, value });
    return value;
  }

  /** The version one copy of an engine reports, or `undefined` when it cannot be read. */
  async readVersion(
    executable: string,
    facts: Pick<InstalledEngineUpdateFacts, "executableName" | "minimumVersion" | "version">,
    signal?: AbortSignal,
  ): Promise<string | undefined> {
    if (signal?.aborted) return undefined;
    const target = await realpath(executable).catch(() => executable);
    return this.#readVersion(executable, target, facts, signal).catch(() => undefined);
  }

  async #readVersion(
    visibleExecutable: string,
    executable: string,
    facts: InstalledEngineUpdateFacts,
    signal?: AbortSignal,
    fresh = false,
  ): Promise<string> {
    signal?.throwIfAborted();
    const statKey = await versionCacheKey(executable, facts.version.args);
    if (statKey) {
      this.#trackVersionKey(visibleExecutable, executable, statKey);
      const hit = this.#versionMemoryCache.get(statKey) ?? this.#versionCache?.get(statKey);
      // An unchanged version-manager shim may now launch a newer target.
      // Ignore unsupported results left by earlier Runner releases as well.
      if (!fresh && hit && meetsMinimumVersion(hit, facts.minimumVersion)) {
        this.#versionMemoryCache.set(statKey, hit);
        return hit;
      }
      if (hit) {
        this.#versionMemoryCache.delete(statKey);
        this.#versionCache?.delete?.(statKey);
      }
    }
    // A generation that owns an abort signal must be able to end its own probe.
    const sharedKey = signal ? undefined : statKey;
    const pending = sharedKey && this.#versionReads.get(sharedKey);
    if (pending) return pending;
    const reading = this.#runInspection(
      executable,
      facts.version.args,
      processEnvironment(this.#environment, this.#platform),
      signal,
    ).then((result) => {
      signal?.throwIfAborted();
      const match = facts.version.pattern.exec(`${result.stdout}\n${result.stderr}`);
      if (result.code !== 0 || !match?.[1])
        throw new Error(`Could not read ${facts.executableName} version`);
      if (
        statKey &&
        meetsMinimumVersion(match[1], facts.minimumVersion) &&
        (!sharedKey || this.#versionReads.get(sharedKey) === reading)
      ) {
        this.#versionMemoryCache.set(statKey, match[1]);
        this.#versionCache?.set(statKey, match[1]);
      }
      return match[1];
    });
    if (!sharedKey) return reading;
    this.#versionReads.set(sharedKey, reading);
    try {
      return await reading;
    } finally {
      if (this.#versionReads.get(sharedKey) === reading) this.#versionReads.delete(sharedKey);
    }
  }

  #trackVersionKey(visibleExecutable: string, executable: string, key: string): void {
    for (const name of new Set([visibleExecutable, executable])) {
      let keys = this.#versionKeysByExecutable.get(name);
      if (!keys) {
        keys = new Set();
        this.#versionKeysByExecutable.set(name, keys);
      }
      keys.add(key);
    }
  }

  async #ownership(
    visibleExecutable: string,
    executable: string,
    facts: InstalledEngineUpdateFacts,
    signal?: AbortSignal,
  ): Promise<ResolvedOwnership> {
    const command = facts.pccCommand;
    const home = this.#environment.HOME;
    if (command && facts.packageName && home && this.#platform === "linux") {
      const prefix = join(home, ".local");
      const factory =
        executable === join("/opt/opensteer-runner/bin", command) ||
        (/^\/opt\/opensteer-pcc-runners\/[0-9a-f]{64}\/bin$/u.test(dirname(executable)) &&
          basename(executable) === command);
      const updated = executable.startsWith(
        join(prefix, "lib/node_modules", facts.packageName) + sep,
      );
      // Never modify the image or Runner archive. The registry chooses the newest
      // supported copy and passes its absolute path to workers on the same home.
      if (factory || updated) {
        const npm = this.#onPath("npm");
        if (npm) {
          const { plan } = packageManagerPlan(
            { kind: "npm", executable: npm },
            facts,
            this.#environment,
            this.#platform,
          );
          if (plan)
            return { kind: "npm", plan: { ...plan, args: [...plan.args, "--prefix", prefix] } };
        }
      }
    }
    const normalized = slash(executable).toLowerCase();
    if (normalized.includes("/mise/installs/") || normalized.includes("/mise/shims/")) {
      return { detail: "Update this engine with mise." };
    }

    if (facts.packageName) {
      const manager = await this.#nodePackageOwnership(executable, facts.packageName, signal);
      if (manager) return packageManagerPlan(manager, facts, this.#environment, this.#platform);
    }

    const brew = await this.#homebrewOwnership(executable, facts, signal);
    if (brew) return brew;

    const nativeRecognized =
      (facts.native?.realPathEndsWith !== undefined &&
        normalized.endsWith(facts.native.realPathEndsWith.toLowerCase())) ||
      (facts.native?.realPathIncludes?.some((part) => normalized.includes(part.toLowerCase())) ??
        false) ||
      (facts.native?.executableBasename !== undefined &&
        basename(executable).toLowerCase() === facts.native.executableBasename.toLowerCase()) ||
      (facts.native?.launcherFile !== undefined &&
        (await fileContainsMarkers(executable, facts.native.launcherFile)));
    if (facts.native && nativeRecognized) {
      return {
        kind: "native",
        plan: {
          args: facts.native.updateArgs,
          environment: updateEnvironment(
            this.#environment,
            facts,
            this.#platform,
            facts.native.environmentVariables,
          ),
          executable: visibleExecutable,
          serializationKey: `native:${executable}`,
        },
      };
    }
    return unprovenOwnership;
  }

  async #nodePackageOwnership(
    executable: string,
    packageName: string,
    signal?: AbortSignal,
  ): Promise<
    | { readonly kind: Exclude<EnginePackageManager, "homebrew">; readonly executable: string }
    | undefined
  > {
    const normalized = slash(executable).toLowerCase();
    const packagePath = packageName.toLowerCase();
    const containsPackage = normalized.includes(`/node_modules/${packagePath}/`);
    if (
      (normalized.includes("/.bun/bin/") || normalized.includes("/.bun/install/global/")) &&
      containsPackage
    ) {
      const command = this.#onPath("bun");
      if (command) return { executable: command, kind: "bun" };
    }
    const pnpmPatterns = [
      "/.local/share/pnpm/",
      "/library/pnpm/",
      "/local/share/pnpm/",
      "/appdata/local/pnpm/",
      "/pnpm/global/",
    ];
    if (pnpmPatterns.some((part) => normalized.includes(part)) && containsPackage) {
      const command = this.#onPath("pnpm");
      if (command) return { executable: command, kind: "pnpm" };
    }
    if (/\/yarn\/(?:data\/)?global\/node_modules\//.test(normalized) && containsPackage) {
      const command = this.#onPath("yarn");
      if (command) return { executable: command, kind: "yarn" };
    }
    const volta = this.#environment.VOLTA_HOME;
    if (volta && normalized.endsWith("/volta-shim")) {
      const packageDirectory = join(volta, "tools", "image", "packages", packageName);
      if (await isDirectory(packageDirectory)) {
        const command = this.#onPath("volta");
        if (command) return { executable: command, kind: "volta" };
      }
    }
    // On POSIX npm links its global executables into `<prefix>/bin` pointing at
    // `<npmRoot>/<packageName>/...`, so after `realpath` an npm-owned executable
    // always contains `/node_modules/<packageName>/`. Windows (and cross-platform
    // tests) place shims beside `<npmRoot>` (`dirname(executable)/node_modules/<pkg>`).
    // Checking that directory via a cheap `stat` avoids spawning `npm root --global`
    // for Homebrew and native binaries.
    if (
      this.#platform !== "win32" &&
      !containsPackage &&
      !(await isDirectory(join(dirname(executable), "node_modules", packageName)))
    ) {
      return undefined;
    }
    const npm = this.#onPath("npm");
    if (npm) {
      const rootResult = await this.#runInspection(
        npm,
        ["root", "--global"],
        processEnvironment(this.#environment, this.#platform),
        signal,
      );
      const root = rootResult.code === 0 ? rootResult.stdout.trim() : "";
      if (root) {
        const resolvedRoot = await realpath(root).catch(() => root);
        const packageRoot = slash(resolve(resolvedRoot, packageName)).toLowerCase();
        if (normalized === packageRoot || normalized.startsWith(`${packageRoot}/`))
          return { executable: npm, kind: "npm" };
        // On Windows npm's global commands are batch shims in the directory above its root.
        if (
          slash(dirname(executable)).toLowerCase() === slash(dirname(resolvedRoot)).toLowerCase() &&
          (await isDirectory(join(resolvedRoot, packageName)))
        )
          return { executable: npm, kind: "npm" };
      }
    }
    return undefined;
  }

  async #homebrewOwnership(
    executable: string,
    facts: InstalledEngineUpdateFacts,
    signal?: AbortSignal,
  ): Promise<
    | {
        readonly kind: "homebrew";
        readonly plan: EngineUpdatePlan;
        readonly brewName: string;
        readonly brewType: "cask" | "formula";
        readonly manager: string;
      }
    | undefined
  > {
    const match = slash(executable).match(/^(.*)\/(Cellar|Caskroom)\/([^/]+)\/[^/]+\//i);
    if (!match?.[1] || !match[2] || !match[3]) return undefined;
    const brewType = match[2].toLowerCase() === "caskroom" ? "cask" : "formula";
    const expected = brewType === "cask" ? facts.homebrew?.cask : facts.homebrew?.formula;
    if (!expected || expected.toLowerCase() !== match[3].toLowerCase()) return undefined;
    const candidate = join(match[1], "bin", "brew");
    const manager = (await isFile(candidate)) ? candidate : this.#onPath("brew");
    if (!manager) return undefined;
    const prefix = await this.#runInspection(
      manager,
      ["--prefix"],
      processEnvironment(this.#environment, this.#platform),
      signal,
    );
    const vouchedPrefix = await realpath(prefix.stdout.trim()).catch(() =>
      normalize(prefix.stdout.trim()),
    );
    const ownedPrefix = await realpath(match[1]).catch(() => normalize(match[1] ?? ""));
    if (prefix.code !== 0 || vouchedPrefix !== ownedPrefix) return undefined;
    return {
      brewName: expected,
      brewType,
      kind: "homebrew",
      manager,
      plan: {
        args: ["upgrade", ...(brewType === "cask" ? ["--cask"] : []), expected],
        environment: processEnvironment(this.#environment, this.#platform),
        executable: manager,
        serializationKey: `homebrew:${ownedPrefix}`,
      },
    };
  }

  async #latest(
    ownership: ResolvedOwnership,
    facts: InstalledEngineUpdateFacts,
    signal?: AbortSignal,
  ): Promise<string | null> {
    if (
      ownership.kind === "homebrew" &&
      ownership.manager &&
      ownership.brewName &&
      ownership.brewType
    ) {
      const result = await this.#runInspection(
        ownership.manager,
        ["info", "--json=v2", ownership.brewName],
        processEnvironment(this.#environment, this.#platform),
        signal,
      );
      if (result.code !== 0) return null;
      return parseBrewLatestVersion(result.stdout, ownership.brewType);
    }
    if (ownership.kind === "native" && facts.native?.release) {
      const { url, versionField } = facts.native.release;
      const timeout = AbortSignal.timeout(this.#inspectionTimeoutMs);
      const deadline = signal ? AbortSignal.any([timeout, signal]) : timeout;
      const endpoint =
        typeof url === "string"
          ? url
          : await abortable(url(this.#environment, this.#platform, deadline), deadline);
      let value: string | null;
      if (versionField) {
        value = readStringField(await this.#fetchInspection(endpoint, deadline), versionField);
      } else {
        const response = await fetch(endpoint, { signal: deadline });
        if (!response.ok) return null;
        value = (await readBoundedText(response, { signal: deadline, maximumBytes: 128 })).trim();
      }
      return /^v?(\d+\.\d+\.\d+)$/u.exec(value ?? "")?.[1] ?? null;
    }
    if (facts.latest?.kind === "channel-manifest") {
      const requested = this.#environment[facts.latest.channelEnvironment];
      const channel =
        (requested ? facts.latest.channels[requested] : undefined) ??
        facts.latest.channels[facts.latest.defaultChannel];
      if (!channel) return null;
      const manifest = await this.#fetchInspection(
        facts.latest.url.replace("{channel}", channel),
        signal,
      );
      return readStringField(manifest, facts.latest.versionField);
    }
    if (!facts.packageName) return null;
    const npm = this.#onPath("npm");
    if (!npm) return null;
    const result = await this.#runInspection(
      npm,
      ["view", "--json", `${facts.packageName}@latest`, "version"],
      processEnvironment(this.#environment, this.#platform),
      signal,
    );
    return result.code === 0 ? parseNpmLatestVersion(result.stdout) : null;
  }

  #onPath(command: string): string | undefined {
    return resolveCommand(command, {
      cwd: process.cwd(),
      environment: this.#environment,
      platform: hostCommandPlatform(this.#platform),
    })?.path;
  }

  #runInspection(
    executable: string,
    args: readonly string[],
    selected: Readonly<Record<string, string>>,
    callerSignal?: AbortSignal,
  ): Promise<CommandResult> {
    if (callerSignal?.aborted) return Promise.reject(callerSignal.reason);
    const environment = { ...selected, ...engineQuestion };
    const timeout = AbortSignal.timeout(this.#inspectionTimeoutMs);
    const signal = callerSignal ? AbortSignal.any([timeout, callerSignal]) : timeout;
    if (signal.aborted) return Promise.reject(signal.reason);
    if (this.#run === runSupervised) {
      // `runSupervised` wires `signal` into `spawnSupervised` and waits for
      // `process.exited` so shutdown containment never races an exiting child.
      return this.#run(executable, args, environment, signal);
    }
    return abortable(this.#run(executable, args, environment, signal), signal);
  }

  #fetchInspection(url: string, callerSignal?: AbortSignal): Promise<unknown> {
    if (callerSignal?.aborted) return Promise.reject(callerSignal.reason);
    const timeout = AbortSignal.timeout(this.#inspectionTimeoutMs);
    const signal = callerSignal ? AbortSignal.any([timeout, callerSignal]) : timeout;
    if (signal.aborted) return Promise.reject(signal.reason);
    return abortable(this.#fetchJson(url, signal), signal);
  }
}

async function versionCacheKey(
  executable: string,
  args: readonly string[],
): Promise<string | undefined> {
  const identity = await engineFileIdentity(executable).catch(() => undefined);
  return identity && `${identity}\0${args.join("\0")}`;
}

/** File identity shared by CLI version reads, Codex preparation and worker verdicts. */
export async function engineFileIdentity(path: string): Promise<string | undefined> {
  const file = await stat(path, { bigint: true });
  if (!file.isFile()) return undefined;
  return [path, file.dev, file.ino, file.size, file.mtimeNs, file.ctimeNs].join(":");
}

function packageManagerPlan(
  manager: {
    readonly kind: Exclude<EnginePackageManager, "homebrew">;
    readonly executable: string;
  },
  facts: InstalledEngineUpdateFacts,
  environment: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
) {
  const packageName = facts.packageName;
  if (!packageName) return {};
  const versionTarget = `${packageName}@latest`;
  const args: readonly string[] =
    manager.kind === "npm"
      ? ["install", "--global", versionTarget]
      : manager.kind === "pnpm"
        ? ["add", "--global", versionTarget]
        : manager.kind === "bun"
          ? ["add", "--global", versionTarget]
          : manager.kind === "yarn"
            ? ["global", "add", versionTarget]
            : ["install", packageName];
  return {
    kind: manager.kind,
    plan: {
      args,
      environment: updateEnvironment(environment, facts, platform),
      executable: manager.executable,
      serializationKey: `${manager.kind}:${manager.executable}`,
    },
  } as const;
}

function updateEnvironment(
  source: NodeJS.ProcessEnv,
  facts: InstalledEngineUpdateFacts,
  platform: NodeJS.Platform,
  extra: readonly string[] = [],
): Readonly<Record<string, string>> {
  return mergeEnvironment(
    processEnvironment(source, platform, extra),
    facts.updateEnvironment ?? {},
    platform,
  );
}

const updateEnvironmentNames = [
  "BUN_INSTALL",
  "HOME",
  "HOMEBREW_BREW_FILE",
  "HOMEBREW_CACHE",
  "HOMEBREW_CELLAR",
  "HOMEBREW_LIBRARY",
  "HOMEBREW_PREFIX",
  "HOMEBREW_REPOSITORY",
  "HTTPS_PROXY",
  "HTTP_PROXY",
  "LANG",
  "LANGUAGE",
  "LOGNAME",
  "MISE_CACHE_DIR",
  "MISE_CONFIG_DIR",
  "MISE_DATA_DIR",
  "MISE_INSTALL_PATH",
  "MISE_STATE_DIR",
  "MUSE_CHANNEL",
  "NODE_EXTRA_CA_CERTS",
  "NO_PROXY",
  "NPM_CONFIG_PREFIX",
  "PATH",
  "PNPM_HOME",
  "PWD",
  "SHELL",
  "SSL_CERT_DIR",
  "SSL_CERT_FILE",
  "TEMP",
  "TERM",
  "TMP",
  "TMPDIR",
  "USER",
  "VOLTA_HOME",
  "http_proxy",
  "https_proxy",
  "no_proxy",
  "npm_config_prefix",
] as const;

function processEnvironment(
  source: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  extra: readonly string[] = [],
): Readonly<Record<string, string>> {
  const locale = Object.keys(source).filter((name) => name.startsWith("LC_"));
  return selectEnvironment(source, [...updateEnvironmentNames, ...locale, ...extra], platform);
}

async function runSupervised(
  executable: string,
  args: readonly string[],
  environment: Readonly<Record<string, string>>,
  signal: AbortSignal,
): Promise<CommandResult> {
  signal.throwIfAborted();
  const process = spawnSupervised({
    abortGraceMs: 500,
    args,
    cwd: processCwd(environment),
    environment,
    executable,
    maxOutputBytes: maxInspectionBytes,
    signal,
  });
  const stdout = collect(process.stdout);
  const stderr = collect(process.stderr);
  const exit = await process.exited;
  const [out, err] = await Promise.all([stdout, stderr]);
  signal.throwIfAborted();
  return { code: exit.code, stderr: err, stdout: out };
}

function abortable<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolvePromise, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    void operation
      .then(resolvePromise, reject)
      .finally(() => signal.removeEventListener("abort", abort));
  });
}

async function collect(chunks: AsyncIterable<Buffer>): Promise<string> {
  const values: Buffer[] = [];
  for await (const chunk of chunks) values.push(chunk);
  return Buffer.concat(values).toString("utf8");
}

function processCwd(environment: Readonly<Record<string, string>>): string {
  return environment.PWD && resolve(environment.PWD) === environment.PWD
    ? environment.PWD
    : process.cwd();
}

async function isFile(path: string): Promise<boolean> {
  return stat(path).then(
    (value) => value.isFile(),
    () => false,
  );
}

async function isDirectory(path: string): Promise<boolean> {
  return stat(path).then(
    (value) => value.isDirectory(),
    () => false,
  );
}

function slash(path: string): string {
  return path.split(sep).join("/");
}

export function parseNpmLatestVersion(value: string): string | null {
  try {
    const parsed: unknown = JSON.parse(value);
    return typeof parsed === "string" && parsed.trim() ? parsed.trim() : null;
  } catch {
    return null;
  }
}

export function parseBrewLatestVersion(value: string, type: "cask" | "formula"): string | null {
  try {
    const parsed = JSON.parse(value) as {
      readonly casks?: readonly { readonly version?: unknown }[];
      readonly formulae?: readonly { readonly versions?: { readonly stable?: unknown } }[];
    };
    const candidate =
      type === "cask" ? parsed.casks?.[0]?.version : parsed.formulae?.[0]?.versions?.stable;
    if (typeof candidate !== "string") return null;
    const version = candidate.split(",")[0]?.trim();
    return !version || version === "latest" ? null : version;
  } catch {
    return null;
  }
}

export { compareVersions, compareRevisionVersions };

async function fileContainsMarkers(
  path: string,
  proof: { readonly contains: readonly string[]; readonly maxBytes: number },
): Promise<boolean> {
  const details = await stat(path).catch(() => undefined);
  if (!details?.isFile() || details.size > proof.maxBytes) return false;
  const content = await readFile(path, "utf8").catch(() => undefined);
  return content !== undefined && proof.contains.every((marker) => content.includes(marker));
}

function readStringField(value: unknown, field: string): string | null {
  let current: unknown = value;
  for (const part of field.split(".")) {
    if (!current || typeof current !== "object" || !(part in current)) return null;
    current = (current as Record<string, unknown>)[part];
  }
  return typeof current === "string" && current.trim() ? current.trim() : null;
}

function renderCommand(executable: string, args: readonly string[]): string {
  return [executable, ...args]
    .map((part) =>
      /^[a-zA-Z0-9_./:@+-]+$/.test(part) ? part : `'${part.replaceAll("'", `'\\''`)}'`,
    )
    .join(" ");
}
