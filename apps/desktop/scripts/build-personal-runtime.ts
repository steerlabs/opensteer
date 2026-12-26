import { requiredEnvironmentValue } from "@opensteer/shared/envParsing";
import { setFileMode } from "@opensteer/shared/privateFiles";
import { replacePrivateFileAtomically } from "@opensteer/shared/atomicPrivateFile";
/**
 * Assemble one complete, immutable Personal runtime release bundle for exactly
 * one operating system and architecture.
 *
 * `prepare-release-resources.ts` consumes the directory this script writes
 * through `OPENSTEER_PERSONAL_RUNTIME_SOURCE` and fails closed unless the
 * bundle is a self-contained tree with no symbolic links, one `release.json`
 * that declares every file with its SHA-256 digest and mode, and entrypoints
 * and harness executables that are real platform executables for the release
 * architecture.
 *
 * The bundle contains:
 *   - the reviewed PostgreSQL distribution (`postgres`, `initdb`, `pg_isready`,
 *     `pg_dump`, `pg_restore`, `psql`, their shared libraries, and the `share`
 *     tree those binaries resolve relative to their own location), plus an
 *     optional minimal legacy PostgreSQL 17 server for automatic 17 -> 18
 *     upgrades;
 *   - one Node interpreter and fully bundled builds of the Host, Runner,
 *     Browser Harness, and messaging service, each fronted by a native launcher
 *     because Desktop starts entrypoints as plain executables with no
 *     arguments;
 *   - the Native filesystem helper;
 *   - every harness runtime the Runner executes, one per harness catalog entry
 *     (a single executable or a complete official runtime tree), named by the
 *     manifest's `harnesses` block, because the distribution that ships those
 *     bytes is what tells the Runner where they are.
 *
 * Release inputs are never downloaded here. Release CI supplies the reviewed
 * PostgreSQL and Node distributions, and the macOS/Windows release identity
 * signs every Mach-O or PE artifact before its digest is pinned, because the manifest
 * digest is immutable once packaging starts.
 */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import {
  copyFile,
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { arch, platform } from "node:os";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  harnessCatalog,
  shipsHarnessRuntimeBytes,
  type HarnessRuntimeDescriptor,
  type ShippedHarnessCatalogEntry,
} from "@opensteer/core";
import { personalWebBuildId } from "@opensteer/protocol";
import { build } from "tsup";
import { writeWebDistributionManifest } from "../../../scripts/write-web-distribution-manifest.mjs";
import {
  PersonalRuntimeReleaseManifestSchema,
  readPersonalRuntimeRelease,
} from "../src/releases/personal-runtime-release.js";
import { personalRuntimeLayout } from "./personal-runtime-layout.js";
import { hostBuildPlugins } from "../../../scripts/host-build-options.js";
import { pluginEngineExternals } from "../../../scripts/plugin-engine/node-build.js";
import { runnerBuildPlugins } from "../../../scripts/runner-build-options.js";
import { stagePluginEngineRuntime } from "../../../scripts/plugin-engine/stage-runtime.js";
import { hostProcessEntries } from "../../host/src/process-entries.js";
import {
  partitionWindowsRuntimePrograms,
  signWindowsPrograms,
  verifyWindowsSignatureSpecs,
  windowsSignedPrograms,
  windowsVcRuntimeLibraries,
  type WindowsSignatureSpec,
} from "./windows-signing.cjs";
import {
  PE_MACHINE_AMD64,
  PE_MACHINE_ARM64,
  readPeImports,
  type PeImports,
} from "./windows-pe-imports.cjs";
import { postgresReleaseVersion } from "./postgres-release-version.js";
import { pnpmInvocation } from "../../../scripts/pnpm-invocation.js";

const {
  signingKeychainArguments,
  readSigningMode,
  personalRuntimeSigningIdentity,
  personalRuntimeSigningOptions,
} = createRequire(import.meta.url)("./signing-input.cjs") as typeof import("./signing-input.cjs");

const { timePhase } = createRequire(import.meta.url)(
  "../../../scripts/release-phase-timing.cjs",
) as {
  timePhase: <T>(phase: string, work: () => Promise<T>) => Promise<T>;
};
type ArtifactMode = "code" | "data" | "executable";
type TargetOperatingSystem = "darwin" | "linux" | "win32";
type TargetArchitecture = "amd64" | "arm64";

interface StagedArtifact {
  readonly mode: ArtifactMode;
  readonly path: string;
}

const desktopDirectory = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const repositoryRoot = path.resolve(desktopDirectory, "../..");

const layout = personalRuntimeLayout;

const postgresEntrypoints = [
  "initdb",
  "pg_dump",
  "pg_isready",
  "pg_restore",
  "postgres",
  "psql",
] as const;
const legacyPostgresEntrypoints = ["postgres"] as const;
const postgresRuntimeModules = ["dict_snowball", "plpgsql"] as const;

/**
 * Optional native accelerators that the reviewed runtime never ships. They stay
 * unresolved imports inside their own guarded lookups instead of pulling a
 * compiled addon into a signed release.
 */
const unbundledOptionalDependencies = ["bufferutil", "pg-native", "utf-8-validate"];

async function main(): Promise<void> {
  const releaseIdentity = process.env.OPENSTEER_SOURCE_REVISION
    ? (
        createRequire(import.meta.url)("../../../scripts/release-identity.cjs") as {
          requireCanonicalReleaseIdentity: (
            root: string,
            environment: NodeJS.ProcessEnv,
          ) => { sourceRevision: string; version: string };
        }
      ).requireCanonicalReleaseIdentity(repositoryRoot, process.env)
    : undefined;
  const targetOs = targetOperatingSystem();
  const targetArch = targetArchitecture();
  const output = path.resolve(
    requiredEnvironmentValue(
      process.env,
      "OPENSTEER_PERSONAL_RUNTIME_OUTPUT",
      "OPENSTEER_PERSONAL_RUNTIME_OUTPUT is required to assemble a Personal runtime release.",
    ),
  );
  const postgresSource = path.resolve(
    requiredEnvironmentValue(
      process.env,
      "OPENSTEER_PERSONAL_RUNTIME_POSTGRES_SOURCE",
      "OPENSTEER_PERSONAL_RUNTIME_POSTGRES_SOURCE is required to assemble a Personal runtime release.",
    ),
  );
  const postgresVersion = await postgresReleaseVersion(
    postgresSource,
    targetOs,
    (executable, args, timeoutMs) => capture(executable, args, postgresSource, timeoutMs),
  );
  const postgresMajor = Number(postgresVersion.split(".", 1)[0]);
  const legacyPostgres17Raw =
    process.env.OPENSTEER_PERSONAL_RUNTIME_LEGACY_POSTGRES_17_SOURCE?.trim();
  const legacyPostgres17Source = legacyPostgres17Raw ? path.resolve(legacyPostgres17Raw) : null;
  const legacyPostgres17Version = legacyPostgres17Source
    ? await postgresReleaseVersion(
        legacyPostgres17Source,
        targetOs,
        (executable, args, timeoutMs) =>
          capture(executable, args, legacyPostgres17Source, timeoutMs),
      )
    : null;
  if (legacyPostgres17Version) {
    const legacyMajor = Number(legacyPostgres17Version.split(".", 1)[0]);
    if (legacyMajor !== 17 || legacyMajor >= postgresMajor) {
      throw new Error(
        `OPENSTEER_PERSONAL_RUNTIME_LEGACY_POSTGRES_17_SOURCE must be PostgreSQL 17 older than ${postgresMajor}, got ${legacyPostgres17Version}.`,
      );
    }
  }
  const interpreterSource = await resolveInterpreterSource(
    path.resolve(
      requiredEnvironmentValue(
        process.env,
        "OPENSTEER_PERSONAL_RUNTIME_NODE_SOURCE",
        "OPENSTEER_PERSONAL_RUNTIME_NODE_SOURCE is required to assemble a Personal runtime release.",
      ),
    ),
    targetOs,
  );
  const signingMode = targetOs === "darwin" ? readSigningMode() : undefined;
  const legacyIdentity = process.env.OPENSTEER_PERSONAL_RUNTIME_SIGNING_IDENTITY?.trim();
  const signingIdentity =
    signingMode?.mode === "signed" ? signingMode.signing.identity : legacyIdentity;
  if (legacyIdentity && legacyIdentity !== signingIdentity)
    throw Error("Personal runtime identity must match the signing input.");
  const executableSuffix = targetOs === "win32" ? ".exe" : "";
  const hostVersion = releaseIdentity?.version ?? (await workspaceVersion("apps/host"));
  const runnerVersion = releaseIdentity?.version ?? (await workspaceVersion("apps/runner"));
  const staging = `${output}.tmp-${process.pid}`;
  const webBuildDirectory = `${staging}.web-build`;
  await removeDirectory(staging);
  await removeDirectory(webBuildDirectory);
  try {
    const artifacts: StagedArtifact[] = [];
    await stageFile(
      path.join(repositoryRoot, "THIRD_PARTY_NOTICES.md"),
      path.join(staging, "THIRD_PARTY_NOTICES.md"),
    );
    artifacts.push({ mode: "data", path: "THIRD_PARTY_NOTICES.md" });

    artifacts.push(
      ...(await timedNodeService(
        staging,
        "browser-harness",
        path.join(repositoryRoot, "apps/runner/browser-harness/browser-harness.mjs"),
        {
          launcher: `${layout.browserHarnessLauncher}${executableSuffix}`,
          script: layout.browserHarnessScript,
        },
      )),
      ...(await timedNodeService(
        staging,
        "host",
        path.join(repositoryRoot, "apps/host", hostProcessEntries.main),
        {
          launcher: `${layout.hostLauncher}${executableSuffix}`,
          script: layout.hostScript,
        },
        Object.fromEntries(
          Object.entries({ ...hostProcessEntries.workers, ...hostProcessEntries.processes }).map(
            ([worker, entry]) => [worker, path.join(repositoryRoot, "apps/host", entry)],
          ),
        ),
      )),
      ...(await timedNodeService(
        staging,
        "runner",
        path.join(repositoryRoot, "apps/runner/src/main.ts"),
        { launcher: `${layout.runnerLauncher}${executableSuffix}`, script: layout.runnerScript },
      )),
      ...(await timedNodeService(
        staging,
        "channel-runtime",
        path.join(repositoryRoot, "apps/channel-runtime/src/main.ts"),
        {
          launcher: `${layout.channelRuntimeLauncher}${executableSuffix}`,
          script: layout.channelRuntimeScript,
        },
      )),
    );
    artifacts.push(...(await stageSharpRuntime(staging, targetOs, targetArch)));
    artifacts.push(...(await stageCursorSdkRuntime(staging, targetOs, targetArch)));
    artifacts.push(...(await stageVisualRuntime(staging, targetOs)));
    const pluginArtifacts = await stagePluginRuntime(
      staging,
      targetOs,
      targetArch,
      windowsVcRuntimeDirectories(process.env, postgresSource),
    );
    artifacts.push(...pluginArtifacts);
    // The bridge carries the Host's plugin framework, which only its build produces.
    await timePhase("runtime.plugin-framework", () => runPnpm(["--filter", "apps", "build"]));
    await runPnpm([
      "exec",
      "tsx",
      "scripts/plugin-engine/prepare-host.ts",
      path.join(staging, layout.pluginBridge),
    ]);
    await rm(path.join(staging, `${layout.pluginBridge}.map`), { force: true });
    artifacts.push(...(await pluginBridgeArtifacts(staging)));
    await timePhase("runtime.extension", () =>
      runPnpm(["--filter", "@opensteer/browser-extension", "build"]),
    );
    await timePhase("runtime.web", () =>
      runPnpm([
        "--filter",
        "@opensteer/web",
        "exec",
        "vite",
        "build",
        "--outDir",
        webBuildDirectory,
        "--emptyOutDir",
        // Nothing reads the maps on a person's computer, and every launch would check them.
        "--sourcemap",
        "false",
      ]),
    );
    if (!existsSync(path.join(webBuildDirectory, "browser-extension.zip"))) {
      throw new Error("Personal runtime Web distribution is missing the Chrome extension.");
    }
    const webArtifacts = await stageDataTree(webBuildDirectory, staging, layout.web);
    await writeWebDistributionManifest({
      buildId: personalWebBuildId,
      directory: path.join(staging, layout.web),
      hostVersion,
    });
    artifacts.push(...webArtifacts, { mode: "data", path: layout.webManifest });

    const interpreter = personalRuntimeInterpreter(targetOs);
    await stageFile(interpreterSource, path.join(staging, interpreter));
    artifacts.push({ mode: "executable", path: interpreter });

    // One staging pass per engine whose bytes this distribution ships: a file
    // runtime is one executable, a tree runtime is the whole directory its
    // executable resolves siblings in, and a script runtime is the Node
    // package tree the Runner's own interpreter runs. An `installed` engine
    // ships no bytes, so nothing here stages or names one.
    const stagedHarnesses: {
      readonly entry: ShippedHarnessCatalogEntry;
      readonly program: string;
    }[] = [];
    for (const entry of harnessCatalog) {
      if (!shipsHarnessRuntimeBytes(entry)) continue;
      if (entry.runtime.shape === "file") {
        if (entry.kind !== "opencode")
          throw new Error(`Personal runtime ${entry.kind} has no bundled file source.`);
        const program = `${entry.runtime.path}${executableSuffix}`;
        await stageFile(
          bundledHarnessExecutables[entry.kind](targetOs, targetArch),
          path.join(staging, program),
        );
        artifacts.push({ mode: "executable", path: program });
        stagedHarnesses.push({ entry, program });
        continue;
      }
      if (entry.kind !== "codex" && entry.kind !== "pi")
        throw new Error(`Personal runtime ${entry.kind} has no bundled tree source.`);
      // A script is named exactly as the catalog spells it: an interpreter is
      // given a path, not an executable the operating system suffixes.
      const program =
        entry.runtime.shape === "script"
          ? entry.runtime.path
          : `${entry.runtime.path}${executableSuffix}`;
      const runtime =
        entry.runtime.shape === "script"
          ? ({ entryScript: program, shape: "script" } as const)
          : ({ shape: "tree" } as const);
      for (const directory of bundledHarnessTrees[entry.kind](
        targetOs,
        targetArch,
        entry.runtime.treeRoot,
      )) {
        artifacts.push(
          ...(await stageRuntimeTree(
            directory.source,
            staging,
            directory.prefix,
            targetOs,
            runtime,
          )),
        );
      }
      stagedHarnesses.push({ entry, program });
    }

    const nativeFsArtifact = await timePhase("runtime.native-fs", () =>
      stageNativeFsHelper(staging, targetOs, targetArch),
    );
    const nativeFsHelper = nativeFsArtifact.path;
    artifacts.push(nativeFsArtifact);

    // The computer-use helper is built here, beside the other native helper,
    // so one command produces both. It is not staged into this bundle: it is
    // an app of its own that LaunchServices starts, so it ships as a
    // top-level `extraResources` entry and `prepare-release-resources.ts`
    // pins it there.
    if (targetOs === "darwin")
      await timePhase("runtime.computer-use", () => buildComputerUseHelper(signingIdentity));

    artifacts.push(
      ...(await timePhase("runtime.postgres", () =>
        stagePostgres(postgresSource, staging, targetOs, {
          architecture: targetArch,
          entrypoints: postgresEntrypoints,
          prefix: layout.postgres,
        }),
      )),
    );
    if (legacyPostgres17Source) {
      artifacts.push(
        ...(await timePhase("runtime.postgres-legacy-17", () =>
          stagePostgres(legacyPostgres17Source, staging, targetOs, {
            architecture: targetArch,
            entrypoints: legacyPostgresEntrypoints,
            prefix: layout.postgresLegacy17,
          }),
        )),
      );
    }
    artifacts.push(
      ...(await stageDataTree(
        path.join(repositoryRoot, "apps/runner/agent-skills"),
        staging,
        layout.agentSkills,
      )),
    );

    await prepareStagedPrograms(staging, artifacts, targetOs, postgresVersion);

    const workerd = pluginArtifacts.find((artifact) => artifact.mode === "executable");
    if (workerd)
      await capture(
        path.join(staging, ...workerd.path.split("/")),
        ["--version"],
        repositoryRoot,
        5_000,
      );

    for (const { entry, program } of stagedHarnesses) {
      const staged = path.join(staging, ...program.split("/"));
      // A script is run by the interpreter this same bundle ships, which is
      // exactly how the Runner will run it; anything else is a version read
      // from bytes the release does not contain.
      let version: string;
      if (entry.runtime.shape === "script") {
        version = await capture(
          path.join(staging, ...interpreter.split("/")),
          [staged, "--version"],
          repositoryRoot,
        );
      } else {
        version = await capture(staged, ["--version"], repositoryRoot);
      }
      if (version !== entry.runtime.expectedVersion) {
        throw new Error(
          `Personal runtime ${entry.label} runtime has unexpected version ${version}.`,
        );
      }
    }

    const files = await Promise.all(
      [...artifacts]
        .sort((left, right) => (left.path < right.path ? -1 : 1))
        .map(async (artifact) => {
          const artifactPath = path.join(staging, ...artifact.path.split("/"));
          await setFileMode(artifactPath, artifact.mode === "executable" ? 0o555 : 0o444);
          return {
            mode: artifact.mode,
            path: artifact.path,
            sha256: createHash("sha256")
              .update(await readFile(artifactPath))
              .digest("hex"),
          };
        }),
    );

    await writeFile(
      path.join(staging, "release.json"),
      `${JSON.stringify({
        architecture: targetArch,
        assets: {
          agentSkills: layout.agentSkills,
          webDistribution: {
            directory: layout.web,
            hostVersion,
            manifest: layout.webManifest,
          },
        },
        entrypoints: {
          browserHarness: `${layout.browserHarnessLauncher}${executableSuffix}`,
          channelRuntime: `${layout.channelRuntimeLauncher}${executableSuffix}`,
          host: `${layout.hostLauncher}${executableSuffix}`,
          initdb: `${layout.postgres}/bin/initdb${executableSuffix}`,
          nativeFsHelper,
          node: interpreter,
          pgDump: `${layout.postgres}/bin/pg_dump${executableSuffix}`,
          pgIsReady: `${layout.postgres}/bin/pg_isready${executableSuffix}`,
          pgRestore: `${layout.postgres}/bin/pg_restore${executableSuffix}`,
          postgres: `${layout.postgres}/bin/postgres${executableSuffix}`,
          psql: `${layout.postgres}/bin/psql${executableSuffix}`,
          runner: `${layout.runnerLauncher}${executableSuffix}`,
        },
        files,
        harnesses: Object.fromEntries(
          stagedHarnesses.map(({ entry, program }) => [entry.kind, program]),
        ),
        hostVersion,
        ...(legacyPostgres17Version
          ? {
              legacyPostgres: {
                major: 17,
                postgres: `${layout.postgresLegacy17}/bin/postgres${executableSuffix}`,
                version: legacyPostgres17Version,
              },
            }
          : {}),
        operatingSystem: targetOs,
        postgresMajor,
        postgresVersion,
        runnerVersion,
        schemaVersion: 8,
      })}\n`,
      { encoding: "utf8", mode: 0o444 },
    );

    // Surface schema issues before the runtime reader wraps them for the UI.
    PersonalRuntimeReleaseManifestSchema.parse(
      JSON.parse(await readFile(path.join(staging, "release.json"), "utf8")),
    );

    // Fail here rather than during packaging: this is the exact verifier the
    // packaged Desktop runs against the bundle it starts.
    await timePhase("runtime.verify", () =>
      readPersonalRuntimeRelease(staging, {
        architecture: targetArch,
        operatingSystem: targetOs,
      }),
    );

    await removeDirectory(output);
    await renameDirectory(staging, output);
    if (releaseIdentity) {
      await replacePrivateFileAtomically(
        `${output}.provenance.json`,
        `${JSON.stringify({
          schemaVersion: 1,
          ...releaseIdentity,
          runnerSourceRevision:
            process.env.OPENSTEER_RUNNER_SOURCE_REVISION ?? releaseIdentity.sourceRevision,
          releaseManifestSha256: createHash("sha256")
            .update(await readFile(path.join(output, "release.json")))
            .digest("hex"),
        })}\n`,
      );
    }
    await removeDirectory(webBuildDirectory);
    process.stdout.write(`${output}\n`);
  } catch (error) {
    await removeDirectory(staging).catch(() => undefined);
    await removeDirectory(webBuildDirectory).catch(() => undefined);
    throw error;
  }
}

/** Finalize the executable bytes and permissions before the first staged probe or digest. */
export async function prepareStagedPrograms(
  staging: string,
  artifacts: readonly StagedArtifact[],
  targetOs: TargetOperatingSystem,
  postgresVersion: string,
  options: {
    readonly verifyUpstreamSignatures?: (
      specs: readonly WindowsSignatureSpec[],
    ) => readonly string[];
  } = {},
): Promise<void> {
  // Every file is staged 0644. The probes below and the bundle's own launchers execute these,
  // so they become executable before anything runs them (signing sets the same mode on macOS).
  if (targetOs !== "win32") {
    for (const artifact of artifacts)
      if (artifact.mode === "executable")
        await setFileMode(path.join(staging, ...artifact.path.split("/")), 0o755);
  }

  if (targetOs === "win32" && process.env.OPENSTEER_DESKTOP_RELEASE === "1") {
    const { releaseSigned, upstream } = partitionWindowsRuntimePrograms(
      windowsSignedPrograms({ files: artifacts }),
    );
    if (upstream.length > 0) {
      await timePhase("runtime.verify-upstream-signatures", async () => {
        (options.verifyUpstreamSignatures ?? verifyWindowsSignatureSpecs)(
          upstream.map(({ path: program, expectedPublishers }) => ({
            file: path.join(staging, ...program.split("/")),
            expectedPublisher: expectedPublishers,
          })),
        );
      });
      process.stdout.write(
        `Verified ${upstream.length} pinned upstream-signed Windows runtime program(s).\n`,
      );
    }
    // Every unique release-signed program in one call, so Azure Artifact Signing signs them in
    // one batch and byte-identical copies (Visual C++ runtime beside PostgreSQL and workerd) are
    // signed once and copied over; pinned upstream-signed binaries keep their vendor signatures.
    await timePhase("runtime.sign", () =>
      signUniqueWindowsPrograms(
        releaseSigned.map((program) => path.join(staging, ...program.split("/"))),
      ),
    );
  }

  if (targetOs === "darwin") {
    await assertNoExternalDarwinDependencies(staging, artifacts);
    await timePhase("runtime.sign", () =>
      signMachOArtifacts(staging, artifacts, personalRuntimeSigningIdentity()),
    );
  }

  // The staged server must start from inside the bundle: on Windows its DLLs, and on Linux its
  // runtime library path, are only proven by running the copy rather than the source.
  if (targetOs !== "darwin") {
    const stagedPostgres = path.join(staging, ...layout.postgres.split("/"));
    const stagedVersion = await postgresReleaseVersion(
      stagedPostgres,
      targetOs,
      (executable, args, timeoutMs) => capture(executable, args, stagedPostgres, timeoutMs),
    );
    if (stagedVersion !== postgresVersion)
      throw new Error(`Personal runtime PostgreSQL reports ${stagedVersion} after staging.`);
  }
}

export interface UniqueWindowsSigningSummary {
  readonly total: number;
  readonly unique: number;
  readonly reused: number;
}

/**
 * Sign each byte-distinct Windows PE program once and copy the signed bytes to any byte-identical
 * siblings (e.g., Visual C++ runtime DLLs staged beside both PostgreSQL and workerd) before the
 * release manifest hashes every staged file individually.
 */
export async function signUniqueWindowsPrograms(
  files: readonly string[],
  sign: (targets: readonly string[]) => Promise<void> = signWindowsPrograms,
): Promise<UniqueWindowsSigningSummary> {
  const resolved = [...new Set(files.map((file) => path.resolve(file)))];
  if (resolved.length === 0) return { total: 0, unique: 0, reused: 0 };
  const groups = new Map<string, { readonly path: string; readonly mode: number }[]>();
  for (const file of resolved) {
    const metadata = await lstat(file);
    if (!metadata.isFile() || metadata.isSymbolicLink())
      throw new Error(`Windows program ${file} must be a real regular file.`);
    const digest = createHash("sha256")
      .update(await readFile(file))
      .digest("hex");
    const group = groups.get(digest) ?? [];
    group.push({ path: file, mode: metadata.mode & 0o777 });
    groups.set(digest, group);
  }
  const uniqueTargets = [...groups.values()].map(([primary]) => primary!.path);
  const summary: UniqueWindowsSigningSummary = {
    total: resolved.length,
    unique: uniqueTargets.length,
    reused: resolved.length - uniqueTargets.length,
  };
  process.stdout.write(
    `Signing ${summary.unique} unique Windows runtime program(s) (${summary.total} staged, ${summary.reused} byte-identical copy(ies) reused).\n`,
  );
  await sign(uniqueTargets);
  for (const [primary, ...duplicates] of groups.values()) {
    for (const duplicate of duplicates) {
      await copyFile(primary!.path, duplicate.path);
      await setFileMode(duplicate.path, duplicate.mode);
    }
  }
  return summary;
}

export async function stageNativeFsHelper(
  staging: string,
  targetOs: TargetOperatingSystem,
  targetArch: TargetArchitecture,
): Promise<StagedArtifact> {
  const nativeFsHelper = `${layout.nativeFsHelper}${targetOs === "win32" ? ".exe" : ""}`;
  await buildGo({
    output: path.join(staging, ...nativeFsHelper.split("/")),
    sourceDirectory: path.join(repositoryRoot, "apps/runner/native-fs-helper"),
    targetArch,
    targetOs,
  });
  return { mode: "executable", path: nativeFsHelper };
}

export async function stageDataTree(
  source: string,
  staging: string,
  prefix: string,
): Promise<readonly StagedArtifact[]> {
  const artifacts: StagedArtifact[] = [];
  const walk = async (current: string, relativeDirectory: string): Promise<void> => {
    for (const entry of await readdir(current, { withFileTypes: true })) {
      const relative = `${relativeDirectory}/${entry.name}`;
      if (entry.isSymbolicLink()) {
        throw new Error(`Personal runtime data asset ${relative} must not be a symbolic link.`);
      }
      if (entry.isDirectory()) {
        await walk(path.join(current, entry.name), relative);
        continue;
      }
      if (!entry.isFile()) {
        throw new Error(`Personal runtime data asset ${relative} has an unsupported file type.`);
      }
      await stageFile(path.join(current, entry.name), path.join(staging, ...relative.split("/")));
      artifacts.push({ mode: "data", path: relative });
    }
  };
  await walk(source, prefix);
  return artifacts;
}

/** Every raw worker module must be in the hashed Personal runtime manifest. */
export async function pluginBridgeArtifacts(staging: string): Promise<readonly StagedArtifact[]> {
  const root = `${layout.pluginBridge}.modules`;
  const artifacts: StagedArtifact[] = [{ mode: "data", path: layout.pluginBridge }];
  for (const worker of ["runtime", "compiler"]) {
    const prefix = `${root}/${worker}`;
    for (const entry of await readdir(path.join(staging, prefix), { withFileTypes: true })) {
      if (!entry.isFile()) throw new Error(`Invalid plugin runtime artifact ${entry.name}`);
      artifacts.push({ mode: "data", path: `${prefix}/${entry.name}` });
    }
  }
  return artifacts;
}

/**
 * Build one Node service into a single self-contained module plus its native
 * launcher. A Personal runtime release may not contain symbolic links and
 * declares every file it ships, so an installed `node_modules` tree is not a
 * releasable shape; the service is bundled instead.
 */
async function timedNodeService(...args: Parameters<typeof stageNodeService>) {
  return timePhase(`runtime.service.${args[1]}`, () => stageNodeService(...args));
}

export async function stageNodeService(
  staging: string,
  service: "browser-harness" | "channel-runtime" | "host" | "runner",
  entry: string,
  destination: { readonly launcher: string; readonly script: string },
  /** Worker thread modules the service loads from beside its script, by name. */
  workers: Readonly<Record<string, string>> = {},
): Promise<readonly StagedArtifact[]> {
  await bundleNodeService(
    path.join(staging, ...destination.script.split("/")),
    service,
    entry,
    workers,
  );

  const launcherDirectory = path.dirname(path.join(staging, ...destination.launcher.split("/")));
  const targetOs = targetOperatingSystem();
  await timePhase(`runtime.launcher.${service}`, () =>
    buildGo({
      linkerFlags: launcherLinkerFlags(destination, personalRuntimeInterpreter(targetOs)),
      output: path.join(launcherDirectory, path.basename(destination.launcher)),
      sourceDirectory: path.join(desktopDirectory, "personal-runtime-launcher"),
      targetArch: targetArchitecture(),
      targetOs,
    }),
  );

  return [
    { mode: "code", path: destination.script },
    ...Object.keys(workers).map(
      (worker) =>
        ({
          mode: "code",
          path: path.posix.join(path.posix.dirname(destination.script), `${worker}.mjs`),
        }) as const,
    ),
    { mode: "executable", path: destination.launcher },
  ];
}

/** The bundle's Node interpreter as the target names it: the launchers `Lstat` this exact file. */
export function personalRuntimeInterpreter(targetOs: TargetOperatingSystem): string {
  return `${layout.interpreter}${targetOs === "win32" ? ".exe" : ""}`;
}

/** The interpreter and script a launcher pins, each relative to the launcher's own directory. */
export function launcherLinkerFlags(
  destination: { readonly launcher: string; readonly script: string },
  interpreter: string,
): readonly string[] {
  const directory = path.posix.dirname(destination.launcher);
  return [
    `-X main.interpreterRelativePath=${path.posix.relative(directory, interpreter)}`,
    `-X main.scriptRelativePath=${path.posix.relative(directory, destination.script)}`,
  ];
}

/** Each service bundles with the plugins its own app declares, so this build cannot drift from it. */
const serviceBuildPlugins = {
  "browser-harness": [],
  "channel-runtime": [],
  host: hostBuildPlugins,
  runner: runnerBuildPlugins,
} as const;

/**
 * Bundle a service's entry into `scriptPath`, and each of its worker threads
 * beside it as `<name>.mjs`, where the service loads them from.
 */
export async function bundleNodeService(
  scriptPath: string,
  service: "browser-harness" | "channel-runtime" | "host" | "runner",
  entry: string,
  workers: Readonly<Record<string, string>> = {},
): Promise<void> {
  // Both resolve the native decoder staged beside them by `stageSharpRuntime`;
  // the Runner also resolves `@cursor/sdk` staged by `stageCursorSdkRuntime`.
  const unbundled =
    service === "host"
      ? ["sharp", "playwright-core", ...pluginEngineExternals]
      : service === "runner"
        ? ["sharp", "@cursor/sdk"]
        : [];
  await mkdir(path.dirname(scriptPath), { mode: 0o700, recursive: true });
  await timePhase(`runtime.bundle.${service}`, () =>
    build({
      banner: {
        js: "import{createRequire as __opensteerCreateRequire}from'node:module';const require=__opensteerCreateRequire(import.meta.url);",
      },
      bundle: true,
      clean: false,
      config: false,
      entry: { [service]: entry, ...workers },
      external: [...unbundledOptionalDependencies, ...unbundled],
      esbuildPlugins: [...serviceBuildPlugins[service]],
      format: ["esm"],
      noExternal: [
        unbundled.length ? new RegExp(`^(?!(?:${unbundled.join("|")})(?:$|/)).*`, "u") : /.*/u,
      ],
      outDir: path.dirname(scriptPath),
      outExtension: () => ({ js: ".mjs" }),
      platform: "node",
      // Prefix-only builtins (node:sqlite) stop resolving if tsup removes node:.
      removeNodeProtocol: false,
      silent: true,
      sourcemap: false,
      splitting: false,
      target: "node24",
      treeshake: false,
    }),
  );
  await rename(path.join(path.dirname(scriptPath), `${service}.mjs`), scriptPath);
}

/** Sharp's JS and native libraries sit beside host.mjs and runner.mjs so Node's
 * normal package resolver and the addon's own relative library paths see one
 * immutable tree. */
export async function stageSharpRuntime(
  staging: string,
  targetOs: TargetOperatingSystem,
  targetArch: TargetArchitecture,
  modules: string = personalRuntimeLayout.serviceModules,
): Promise<readonly StagedArtifact[]> {
  const hostRequire = createRequire(path.join(repositoryRoot, "apps/host/package.json"));
  const sharpEntry = hostRequire.resolve("sharp");
  const sharpDirectory = await installedPackageDirectory(sharpEntry, "sharp");
  const sharpRequire = createRequire(path.join(sharpDirectory, "package.json"));
  // Desktop ships a glibc Electron and Node on Linux, so the addon is the glibc build whatever
  // libc the build machine has; the packaged gate checks for exactly this package.
  const platformPackage = `${targetOs}-${targetArch === "amd64" ? "x64" : "arm64"}`;
  const packages = [
    { name: "sharp", entry: sharpEntry },
    { name: "@img/colour", entry: sharpRequire.resolve("@img/colour") },
    { name: "detect-libc", entry: sharpRequire.resolve("detect-libc") },
    { name: "semver", entry: sharpRequire.resolve("semver") },
    {
      name: `@img/sharp-${platformPackage}`,
      entry: sharpRequire.resolve(`@img/sharp-${platformPackage}/sharp.node`),
    },
    ...(targetOs === "win32"
      ? []
      : [
          {
            name: `@img/sharp-libvips-${platformPackage}`,
            entry: sharpRequire.resolve(`@img/sharp-libvips-${platformPackage}/versions`),
          },
        ]),
  ];
  const artifacts: StagedArtifact[] = [];
  for (const item of packages) {
    const source = await installedPackageDirectory(item.entry, item.name);
    const prefix = `${modules}/${item.name}`;
    const staged = await stageRuntimeTree(source, staging, prefix, targetOs, { shape: "tree" });
    artifacts.push(
      ...staged.map((artifact) => ({
        ...artifact,
        mode: /\.(?:node|dll|dylib|so(?:\.[0-9.]+)?)$/u.test(artifact.path)
          ? ("code" as const)
          : artifact.mode,
      })),
    );
  }
  return artifacts;
}

const cursorSdkPublishedPlatforms = new Set([
  "darwin-arm64",
  "darwin-x64",
  "linux-arm64",
  "linux-x64",
  "win32-x64",
]);

function optionalNodePackageDirectory(from: string, name: string): string | undefined {
  let directory = path.resolve(from);
  for (;;) {
    const candidate = path.join(directory, "node_modules", ...name.split("/"));
    if (existsSync(path.join(candidate, "package.json"))) return realpathSync(candidate);
    const parent = path.dirname(directory);
    if (parent === directory) return undefined;
    directory = parent;
  }
}

/**
 * `@cursor/sdk` ships pre-bundled ESM chunks loaded dynamically at runtime alongside its
 * `zod` peer dependency and platform native helper package (ripgrep, sandbox helper, and
 * tree-sitter addons). Stage those files beside `runner.mjs` so both the Runner and the
 * isolated Cursor SDK worker resolve one immutable tree without esbuild globbing `.d.ts` files.
 */
export async function stageCursorSdkRuntime(
  staging: string,
  targetOs: TargetOperatingSystem,
  targetArch: TargetArchitecture,
  modules: string = personalRuntimeLayout.serviceModules,
): Promise<readonly StagedArtifact[]> {
  const runnerRoot = path.join(repositoryRoot, "apps/runner");
  const sdkDirectory = nodePackageDirectory(runnerRoot, "@cursor/sdk");
  const zodDirectory =
    optionalNodePackageDirectory(sdkDirectory, "zod") ?? nodePackageDirectory(runnerRoot, "zod");
  const platformPackage = `${targetOs}-${targetArch === "amd64" ? "x64" : "arm64"}`;
  const platformPackageName = `@cursor/sdk-${platformPackage}`;
  const platformDirectory = optionalNodePackageDirectory(sdkDirectory, platformPackageName);
  const hostArch = process.arch === "x64" ? "amd64" : process.arch;
  if (
    !platformDirectory &&
    cursorSdkPublishedPlatforms.has(platformPackage) &&
    targetOs === process.platform &&
    targetArch === hostArch
  ) {
    throw new Error(`The ${platformPackageName} package is missing from the release installation.`);
  }

  const artifacts: StagedArtifact[] = [];
  const stageFilteredTree = async (
    sourceRoot: string,
    prefix: string,
    includeFile: (relativeFromPackage: string, name: string) => boolean,
    modeForFile: (
      sourcePath: string,
      relative: string,
      name: string,
    ) => Promise<StagedArtifact["mode"]>,
  ): Promise<void> => {
    const walk = async (current: string, relFromPkg: string): Promise<void> => {
      for (const entry of await readdir(current, { withFileTypes: true })) {
        const nextRelFromPkg = relFromPkg ? `${relFromPkg}/${entry.name}` : entry.name;
        const relative = `${prefix}/${nextRelFromPkg}`;
        if (entry.isSymbolicLink()) {
          throw new Error(`Personal runtime asset ${relative} must not be a symbolic link.`);
        }
        if (entry.isDirectory()) {
          if (entry.name === "node_modules") continue;
          await walk(path.join(current, entry.name), nextRelFromPkg);
          continue;
        }
        if (!entry.isFile()) {
          throw new Error(`Personal runtime asset ${relative} has an unsupported file type.`);
        }
        if (!includeFile(nextRelFromPkg, entry.name)) continue;
        const sourcePath = path.join(current, entry.name);
        await stageFile(sourcePath, path.join(staging, ...relative.split("/")));
        artifacts.push({
          mode: await modeForFile(sourcePath, relative, entry.name),
          path: relative,
        });
      }
    };
    await walk(sourceRoot, "");
  };

  await stageFilteredTree(
    sdkDirectory,
    `${modules}/@cursor/sdk`,
    (relFromPkg, name) =>
      relFromPkg === "package.json" ||
      relFromPkg === "LICENSE.md" ||
      (relFromPkg.startsWith("dist/esm/") &&
        (name.endsWith(".js") || name.endsWith(".LICENSE.txt"))),
    async () => "data",
  );

  await stageFilteredTree(
    zodDirectory,
    `${modules}/zod`,
    (relFromPkg, name) =>
      name === "package.json" ||
      relFromPkg === "LICENSE" ||
      name.endsWith(".js") ||
      name.endsWith(".cjs"),
    async () => "data",
  );

  if (platformDirectory) {
    await stageFilteredTree(
      platformDirectory,
      `${modules}/${platformPackageName}`,
      (_relFromPkg, name) => !name.endsWith(".map"),
      async (sourcePath, relative, name) => {
        if (/\.(?:node|dll|dylib|so(?:\.[0-9.]+)?)$/u.test(relative)) return "code";
        const executable =
          targetOs === "win32"
            ? name.endsWith(".exe")
            : ((await lstat(sourcePath)).mode & 0o111) !== 0;
        return executable ? "executable" : "data";
      },
    );
  }

  return artifacts;
}

/** Playwright uses its adjacent registry, driver and platform-specific resources. */
export async function stageVisualRuntime(staging: string, targetOs: TargetOperatingSystem) {
  const hostRequire = createRequire(path.join(repositoryRoot, "apps/host/package.json"));
  const directory = await installedPackageDirectory(
    hostRequire.resolve("playwright-core"),
    "playwright-core",
  );
  return stageRuntimeTree(
    directory,
    staging,
    layout.serviceModules + "/playwright-core",
    targetOs,
    { shape: "tree" },
  );
}

export async function stagePluginRuntime(
  staging: string,
  targetOs: TargetOperatingSystem,
  targetArch: TargetArchitecture,
  vcRuntimeDirectories: readonly string[] = [],
): Promise<readonly StagedArtifact[]> {
  const files = (
    await stagePluginEngineRuntime(path.join(staging, layout.serviceModules), targetOs, targetArch)
  ).map((file) => ({ ...file, path: `${layout.serviceModules}/${file.path}` }));
  const binary = files.find((file) => file.mode === "executable");
  if (targetOs === "win32" && binary) {
    files.push(
      ...(await stageWorkerdWindowsLibraries(
        vcRuntimeDirectories,
        staging,
        path.posix.dirname(binary.path),
      )),
    );
  }
  return files;
}

/**
 * Where Windows workerd's Visual C++ runtime comes from: the reviewed redistributable directory
 * `OPENSTEER_WINDOWS_VC_RUNTIME_DIR` names, else the copy the reviewed PostgreSQL distribution
 * already ships beside its own programs.
 */
export function windowsVcRuntimeDirectories(
  environment: NodeJS.ProcessEnv,
  postgresSource: string,
): readonly string[] {
  const explicit = environment.OPENSTEER_WINDOWS_VC_RUNTIME_DIR?.trim();
  if (explicit) return [path.resolve(explicit)];
  return [path.join(postgresSource, "bin"), path.join(postgresSource, "lib")];
}

export async function stageWorkerdWindowsLibraries(
  directories: readonly string[],
  staging: string,
  destination: string,
): Promise<StagedArtifact[]> {
  const libraries = new Map<string, string>();
  for (const root of directories) {
    const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
    for (const entry of entries)
      if (entry.isFile() && !libraries.has(entry.name.toLowerCase()))
        libraries.set(entry.name.toLowerCase(), path.join(root, entry.name));
  }
  const artifacts: StagedArtifact[] = [];
  for (const name of windowsVcRuntimeLibraries) {
    const library = libraries.get(name);
    if (!library)
      throw new Error(
        `Windows workerd requires ${name} from OPENSTEER_WINDOWS_VC_RUNTIME_DIR or the reviewed PostgreSQL distribution`,
      );
    const relative = `${destination}/${name}`;
    await stageFile(library, path.join(staging, ...relative.split("/")));
    artifacts.push({ path: relative, mode: "code" });
  }
  return artifacts;
}

async function installedPackageDirectory(entry: string, name: string): Promise<string> {
  let directory = path.dirname(realpathSync(entry));
  while (true) {
    const manifestPath = path.join(directory, "package.json");
    const manifest = await readFile(manifestPath, "utf8").then(
      (content) => JSON.parse(content) as { name?: string },
      () => null,
    );
    if (manifest?.name === name) return directory;
    const parent = path.dirname(directory);
    if (parent === directory)
      throw new Error(`The ${name} package is missing from the release installation.`);
    directory = parent;
  }
}

/**
 * Every harness runtime is resolved from the Runner's own declared
 * dependencies, the same packages its bundled service resolves at run time when
 * no distribution names an executable. Resolving from the Desktop's tree would
 * let a different package version decide which bytes ship.
 *
 * `Record<HarnessKind, …>` is what makes a catalog engine whose bytes nothing
 * here knows how to find a compile error rather than a missing artifact.
 */
const runnerRequire = createRequire(path.join(repositoryRoot, "apps/runner/package.json"));

/** The catalog kinds whose runtime arrives in exactly one of the shapes. */
type HarnessKindWithShape<Shape extends HarnessRuntimeDescriptor["shape"]> = Extract<
  ShippedHarnessCatalogEntry,
  { readonly runtime: { readonly shape: Shape } }
>["kind"];

/** One directory of a staged runtime tree, and where in the bundle it goes. */
interface StagedRuntimeDirectory {
  /** Where it goes, relative to the root of the distribution. */
  readonly prefix: string;
  /** Where the bytes are, in the Runner's own installed dependencies. */
  readonly source: string;
}

const bundledHarnessExecutables: Record<
  HarnessKindWithShape<"file">,
  (targetOs: TargetOperatingSystem, targetArch: TargetArchitecture) => string
> = {
  opencode: bundledOpencodeExecutable,
};

const bundledHarnessTrees: Record<
  HarnessKindWithShape<"script" | "tree">,
  (
    targetOs: TargetOperatingSystem,
    targetArch: TargetArchitecture,
    treeRoot: string,
  ) => readonly StagedRuntimeDirectory[]
> = {
  codex: bundledCodexRuntime,
  pi: bundledPiRuntime,
};

/**
 * The target triples Codex's own `bin/codex.js` launcher uses to pick a vendor
 * directory. The bundle stages that directory whole, so the runtime finds
 * `codex-code-mode-host`, `rg` and its resources exactly where it looks.
 */
const codexVendorTriples = {
  "darwin-arm64": "aarch64-apple-darwin",
  "darwin-x64": "x86_64-apple-darwin",
  "linux-arm64": "aarch64-unknown-linux-musl",
  "linux-x64": "x86_64-unknown-linux-musl",
  "win32-arm64": "aarch64-pc-windows-msvc",
  "win32-x64": "x86_64-pc-windows-msvc",
} as const satisfies Record<string, string>;

function bundledCodexRuntime(
  targetOs: TargetOperatingSystem,
  targetArch: TargetArchitecture,
  treeRoot: string,
): readonly StagedRuntimeDirectory[] {
  const architecture = targetArch === "amd64" ? "x64" : "arm64";
  const triple = codexVendorTriples[`${targetOs}-${architecture}`];
  const codexRequire = createRequire(runnerRequire.resolve("@openai/codex/package.json"));
  const platformManifest = codexRequire.resolve(
    `@openai/codex-${targetOs}-${architecture}/package.json`,
  );
  return [
    { prefix: treeRoot, source: path.join(path.dirname(platformManifest), "vendor", triple) },
  ];
}

/**
 * OpenCode spells the operating system its own way in its platform package
 * names, and `win32` is not one of them. The `-baseline` variants are for x64
 * processors without AVX2 and the `-musl` ones for a musl Linux; a Personal
 * runtime targets neither, so the plain build is what ships.
 */
const opencodePlatforms = {
  darwin: "darwin",
  linux: "linux",
  win32: "windows",
} as const satisfies Record<TargetOperatingSystem, string>;

/**
 * OpenCode is one self-contained Bun executable. `@opencode/cli` itself only
 * carries a stub that its postinstall script hardlinks the platform package
 * over — and that script shells out to `npm install` when it cannot resolve
 * one, so it is never run here. The platform package is an optional
 * dependency pinned to the same version and is resolved directly, the way the
 * platform package is.
 */
function bundledOpencodeExecutable(
  targetOs: TargetOperatingSystem,
  targetArch: TargetArchitecture,
): string {
  const architecture = targetArch === "amd64" ? "x64" : "arm64";
  const opencodeRequire = createRequire(runnerRequire.resolve("@opencode/cli/package.json"));
  const packageName = `@opencode/cli-${opencodePlatforms[targetOs]}-${architecture}`;
  return opencodeRequire.resolve(
    `${packageName}/bin/${targetOs === "win32" ? "opencode.exe" : "opencode"}`,
  );
}

/**
 * Pi is published as JavaScript, so its "runtime" is a Node package tree the
 * bundle's own interpreter runs.
 *
 * The Runner runs `dist/bundle/cli.js`, which inlines the engine but still
 * resolves `jiti` from a sibling `node_modules` at run time to load the
 * extension the driver names with `-e`. Measured against 1.10.0 by staging
 * exactly these two packages and running `--mode rpc` with an `.mjs`
 * extension and with a `.ts` one that imports `typebox`; `typebox` resolves
 * out of pi's own bundle as a jiti virtual module, so it is not a package to
 * stage. Pi 1.2.0 dropped `@earendil-works/chord`, which 0.87.1 also needed.
 */
function bundledPiRuntime(
  _targetOs: TargetOperatingSystem,
  _targetArch: TargetArchitecture,
  treeRoot: string,
): readonly StagedRuntimeDirectory[] {
  const pi = nodePackageDirectory(
    path.join(repositoryRoot, "apps/runner"),
    "@earendil-works/pi-coding-agent",
  );
  return [
    { name: "@earendil-works/pi-coding-agent", source: pi },
    { name: "jiti", source: nodePackageDirectory(pi, "jiti") },
  ].map(({ name, source }) => ({ prefix: `${treeRoot}/node_modules/${name}`, source }));
}

/**
 * Where an installed package lives, found the way Node's own resolver finds
 * it: the nearest `node_modules/<name>` with a manifest in it, walking up from
 * a starting directory. A package's `exports` map decides what may be
 * imported from it, not where it is, so resolving a subpath and climbing back
 * out would depend on what the package happens to publish.
 */
function nodePackageDirectory(from: string, name: string): string {
  let directory = path.resolve(from);
  for (;;) {
    const candidate = path.join(directory, "node_modules", ...name.split("/"));
    if (existsSync(path.join(candidate, "package.json"))) return realpathSync(candidate);
    const parent = path.dirname(directory);
    if (parent === directory) throw new Error(`The Runner does not install ${name}.`);
    directory = parent;
  }
}

/**
 * Stage a complete third-party runtime tree, preserving the relative paths its
 * own executables resolve against. Unlike {@link stageDataTree} the source's
 * execute bit decides the artifact mode, because a runtime ships programs it
 * spawns alongside the data files it reads.
 *
 * A `script` runtime is npm packages rather than a platform build. Exactly one
 * file in it is a program — the entry script the Runner names — and it is code
 * an interpreter reads, never an executable the release verifier would check
 * for this architecture's machine code; everything else is a module or a data
 * file the entry script reads. The package manager's own `node_modules` inside
 * such a package is not staged: every package the tree needs is staged beside
 * it, and what is left there are shims naming directories on the build machine.
 */
export async function stageRuntimeTree(
  source: string,
  staging: string,
  prefix: string,
  targetOs: TargetOperatingSystem,
  runtime: { readonly shape: "tree" } | { readonly entryScript: string; readonly shape: "script" },
): Promise<readonly StagedArtifact[]> {
  const artifacts: StagedArtifact[] = [];
  const walk = async (current: string, relativeDirectory: string): Promise<void> => {
    for (const entry of await readdir(current, { withFileTypes: true })) {
      const relative = `${relativeDirectory}/${entry.name}`;
      if (entry.isSymbolicLink()) {
        throw new Error(`Personal runtime asset ${relative} must not be a symbolic link.`);
      }
      if (entry.isDirectory()) {
        if (runtime.shape === "script" && entry.name === "node_modules") continue;
        await walk(path.join(current, entry.name), relative);
        continue;
      }
      if (!entry.isFile()) {
        throw new Error(`Personal runtime asset ${relative} has an unsupported file type.`);
      }
      const sourcePath = path.join(current, entry.name);
      if (runtime.shape === "script") {
        // Debugger maps are not runtime inputs. Excluding them keeps the signed
        // manifest bounded as engine packages add generated debugging output.
        if (entry.name.endsWith(".map")) continue;
        await stageFile(sourcePath, path.join(staging, ...relative.split("/")));
        artifacts.push({
          mode: relative === runtime.entryScript ? "code" : "data",
          path: relative,
        });
        continue;
      }
      const executable =
        targetOs === "win32"
          ? entry.name.endsWith(".exe")
          : ((await lstat(sourcePath)).mode & 0o111) !== 0;
      await stageFile(sourcePath, path.join(staging, ...relative.split("/")));
      artifacts.push({ mode: executable ? "executable" : "data", path: relative });
    }
  };
  await walk(source, prefix);
  return artifacts;
}

/**
 * Copy exactly the PostgreSQL files the Personal Deployment starts and the
 * files those binaries resolve relative to their own location. Static archives,
 * development headers, documentation, and the client programs Desktop never
 * runs stay out of the signed release.
 */
export async function stagePostgres(
  source: string,
  staging: string,
  targetOs: TargetOperatingSystem,
  options: {
    readonly architecture?: TargetArchitecture;
    readonly entrypoints: readonly string[];
    readonly prefix: string;
    readonly readPeImports?: (file: string) => Promise<PeImports> | PeImports;
  },
  readDynamic: (file: string) => Promise<ElfDynamic> = readElfDynamic,
): Promise<readonly StagedArtifact[]> {
  const executableSuffix = targetOs === "win32" ? ".exe" : "";
  const artifacts: StagedArtifact[] = [];
  for (const entrypoint of options.entrypoints) {
    const relative = `${options.prefix}/bin/${entrypoint}${executableSuffix}`;
    await stageFile(
      path.join(source, "bin", `${entrypoint}${executableSuffix}`),
      path.join(staging, ...relative.split("/")),
    );
    artifacts.push({ mode: "executable", path: relative });
  }

  const libraryExtension = targetOs === "darwin" ? ".dylib" : targetOs === "win32" ? ".dll" : ".so";
  let stagedWindowsModules: ReadonlySet<string> | undefined;
  let readWindowsImports: ((file: string) => Promise<PeImports> | PeImports) | undefined;
  if (targetOs === "darwin") {
    for (const entry of await readdir(path.join(source, "lib"), { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith(libraryExtension)) continue;
      const relative = `${options.prefix}/lib/${entry.name}`;
      await stageFile(
        path.join(source, "lib", entry.name),
        path.join(staging, ...relative.split("/")),
      );
      artifacts.push({ mode: "code", path: relative });
    }
  } else if (targetOs === "win32") {
    const expectedMachine = options.architecture === "arm64" ? PE_MACHINE_ARM64 : PE_MACHINE_AMD64;
    readWindowsImports =
      options.readPeImports ?? ((file) => readPeImports(file, { expectedMachine }));
    const windowsStaged = await stageWindowsPostgresLibraries(
      source,
      staging,
      options.prefix,
      options.entrypoints,
      readWindowsImports,
    );
    artifacts.push(...windowsStaged.artifacts);
    stagedWindowsModules = windowsStaged.modules;
  } else {
    for (const [name, file] of await linuxSharedLibraries(path.join(source, "lib"), readDynamic)) {
      const relative = `${options.prefix}/lib/${name}`;
      await stageFile(file, path.join(staging, ...relative.split("/")));
      artifacts.push({ mode: "code", path: relative });
    }
  }

  // The reviewed distribution keeps loadable modules either flat in lib/
  // (already staged by the shared-library pass above) or under
  // lib/postgresql/. Each required module must ship from wherever this
  // distribution actually puts it, preserving its relative location so the
  // binaries' own $libdir resolution keeps working in the bundle.
  // Windows already stages the full core module set (a superset of
  // `postgresRuntimeModules`) in `stageWindowsPostgresLibraries`.
  if (targetOs !== "win32") {
    for (const module of postgresRuntimeModules) {
      const moduleName = `${module}${libraryExtension}`;
      const nestedSource = path.join(source, "lib", "postgresql", moduleName);
      const nestedPresent = await lstat(nestedSource).then(
        (stats) => stats.isFile(),
        () => false,
      );
      if (nestedPresent) {
        const relative = `${options.prefix}/lib/postgresql/${moduleName}`;
        await stageFile(nestedSource, path.join(staging, ...relative.split("/")));
        artifacts.push({ mode: "code", path: relative });
        continue;
      }
      if (!artifacts.some((artifact) => artifact.path === `${options.prefix}/lib/${moduleName}`)) {
        throw new Error(
          `PostgreSQL runtime module ${moduleName} is missing from the reviewed distribution.`,
        );
      }
    }
  }

  if (targetOs === "linux") await assertLinuxLibraryClosure(staging, artifacts, readDynamic);
  if (targetOs === "win32")
    await assertWindowsLibraryClosure(staging, artifacts, options.prefix, readWindowsImports!);

  const shareRoot = path.join(source, "share");
  let sawWindowsExtensions = false;
  const walk = async (current: string, prefix: string): Promise<void> => {
    for (const entry of await readdir(current, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) continue;
      const relative = `${prefix}/${entry.name}`;
      if (entry.isDirectory()) {
        if (relative === `${options.prefix}/share/doc`) continue;
        // macOS and Linux build PostgreSQL without NLS and the runtime runs with LANG=C/LC_ALL=C.
        if (targetOs === "win32" && relative === `${options.prefix}/share/locale`) continue;
        if (targetOs === "win32" && relative === `${options.prefix}/share/extension`) {
          sawWindowsExtensions = true;
          artifacts.push(
            ...(await stageWindowsPostgresExtensions(
              path.join(current, entry.name),
              staging,
              relative,
              stagedWindowsModules!,
            )),
          );
          continue;
        }
        await walk(path.join(current, entry.name), relative);
        continue;
      }
      if (!entry.isFile()) continue;
      await stageFile(path.join(current, entry.name), path.join(staging, ...relative.split("/")));
      artifacts.push({ mode: "data", path: relative });
    }
  };
  await walk(shareRoot, `${options.prefix}/share`);
  if (targetOs === "win32") {
    if (!sawWindowsExtensions && options.entrypoints.some((ep) => ep.toLowerCase() === "initdb"))
      throw new Error("Windows PostgreSQL distribution is missing share/extension.");
    await assertWindowsShareModuleReferences(
      staging,
      artifacts,
      options.prefix,
      stagedWindowsModules!,
    );
  }
  return artifacts;
}

/** Core server modules shipped by macOS and Linux PostgreSQL builds alongside BKI conversions. */
const windowsPostgresCoreModules = [
  ...postgresRuntimeModules,
  "libpqwalreceiver",
  "pgoutput",
] as const;

/** Windows 10+ Universal C Runtime API-set forwarders resolved directly by the OS loader. */
const windowsUcrtDll = /^api-ms-win-crt-[a-z0-9-]+-l1-1-0\.dll$/u;

/**
 * Exact System32 DLLs imported by the reviewed PostgreSQL 18 runtime and its Visual C++ runtime.
 * Anything outside this allowlist and UCRT must ship in the bundle's `bin/` directory, failing
 * closed rather than silently resolving from the build machine or host PATH.
 */
const windowsSystemDlls: ReadonlySet<string> = new Set([
  "advapi32.dll",
  "bcrypt.dll",
  "crypt32.dll",
  "kernel32.dll",
  "secur32.dll",
  "shell32.dll",
  "user32.dll",
  "wldap32.dll",
  "ws2_32.dll",
]);

function isWindowsSystemDll(name: string): boolean {
  return windowsUcrtDll.test(name) || windowsSystemDlls.has(name);
}

const postgresLibdirPattern = /\$libdir\/([^\s'",;)]+)/gu;
const extensionModulePathnamePattern =
  /^\s*module_pathname\s*=\s*(?:'([^']+)'|"([^"]+)"|([^\s#]+))\s*(?:#.*)?$/mu;

function parseLibdirModuleName(raw: string, sourceLabel: string): string {
  const normalized = raw.replace(/\.dll$/iu, "").toLowerCase();
  if (!/^[a-z0-9_][a-z0-9_.-]*$/u.test(normalized) || normalized.includes(".."))
    throw new Error(`Invalid PostgreSQL $libdir module reference ${raw} in ${sourceLabel}.`);
  return normalized;
}

async function windowsPostgresRequiredModules(source: string): Promise<readonly string[]> {
  const bkiPath = path.join(source, "share", "postgres.bki");
  const metadata = await lstat(bkiPath).catch(() => null);
  if (!metadata?.isFile() || metadata.isSymbolicLink())
    throw new Error("Windows PostgreSQL distribution is missing share/postgres.bki.");
  const bki = await readFile(bkiPath, "utf8");
  const modules = new Set<string>(windowsPostgresCoreModules);
  for (const match of bki.matchAll(postgresLibdirPattern))
    modules.add(parseLibdirModuleName(match[1]!, "share/postgres.bki"));
  return [...modules].sort();
}

async function windowsDllMap(
  directory: string,
  label: string,
  options: { readonly allowMissing?: boolean } = {},
): Promise<Map<string, string>> {
  const map = new Map<string, string>();
  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch (error) {
    if (options.allowMissing && (error as NodeJS.ErrnoException).code === "ENOENT") return map;
    throw error;
  }
  for (const entry of entries) {
    if (!entry.name.toLowerCase().endsWith(".dll")) continue;
    if (entry.isSymbolicLink())
      throw new Error(`Windows PostgreSQL ${label} DLL ${entry.name} must not be a symbolic link.`);
    if (!entry.isFile()) continue;
    const key = entry.name.toLowerCase();
    if (map.has(key))
      throw new Error(
        `Windows PostgreSQL ${label} has case-colliding DLL names: ${map.get(key)} and ${entry.name}.`,
      );
    map.set(key, entry.name);
  }
  return map;
}

/**
 * Stage the exact Windows PostgreSQL runtime closure: the core server modules (matching macOS and
 * Linux: plpgsql, dict_snowball, libpqwalreceiver, pgoutput, plus every `$libdir/*` conversion in
 * `share/postgres.bki`) and the transitive static + delay-load `bin/*.dll` closure imported by the
 * staged entrypoints and modules. Unused StackBuilder wxWidgets, ecpg, libcurl, and contrib DLLs
 * stay out of the signed bundle.
 */
async function stageWindowsPostgresLibraries(
  source: string,
  staging: string,
  prefix: string,
  entrypoints: readonly string[],
  readImports: (file: string) => Promise<PeImports> | PeImports,
): Promise<{
  readonly artifacts: readonly StagedArtifact[];
  readonly modules: ReadonlySet<string>;
}> {
  const binDlls = await windowsDllMap(path.join(source, "bin"), "bin/");
  for (const [lowerName, actualName] of binDlls) {
    if (isWindowsSystemDll(lowerName))
      throw new Error(
        `Windows PostgreSQL bin/ contains ${actualName}, which collides with a Windows system DLL.`,
      );
  }
  const libDlls = await windowsDllMap(path.join(source, "lib"), "lib/");
  const nestedLibDlls = await windowsDllMap(
    path.join(source, "lib", "postgresql"),
    "lib/postgresql/",
    { allowMissing: true },
  );

  const requiredModules = await windowsPostgresRequiredModules(source);
  const artifacts: StagedArtifact[] = [];
  const stagedModules = new Set<string>();
  const queue: {
    readonly kind: "bin" | "lib";
    readonly relativePath: string;
    readonly diskPath: string;
  }[] = [];

  for (const entrypoint of entrypoints) {
    const relativePath = `${prefix}/bin/${entrypoint}.exe`;
    queue.push({
      kind: "bin",
      relativePath,
      diskPath: path.join(staging, ...relativePath.split("/")),
    });
  }

  for (const module of requiredModules) {
    const dllKey = `${module}.dll`;
    const flatName = libDlls.get(dllKey);
    const nestedName = nestedLibDlls.get(dllKey);
    if (flatName && nestedName)
      throw new Error(
        `Windows PostgreSQL module ${dllKey} exists in both lib/ and lib/postgresql/.`,
      );
    if (!flatName && !nestedName)
      throw new Error(
        `PostgreSQL runtime module ${dllKey} is missing from the reviewed distribution.`,
      );
    const relativePath = flatName
      ? `${prefix}/lib/${flatName}`
      : `${prefix}/lib/postgresql/${nestedName}`;
    const sourcePath = flatName
      ? path.join(source, "lib", flatName)
      : path.join(source, "lib", "postgresql", nestedName!);
    const diskPath = path.join(staging, ...relativePath.split("/"));
    await stageFile(sourcePath, diskPath);
    artifacts.push({ mode: "code", path: relativePath });
    stagedModules.add(module);
    queue.push({ kind: "lib", relativePath, diskPath });
  }

  const hasPostgresExe = entrypoints.some((entrypoint) => entrypoint.toLowerCase() === "postgres");
  const stagedBinDlls = new Set<string>();

  while (queue.length > 0) {
    const current = queue.shift()!;
    const parsed = await readImports(current.diskPath);
    for (const rawImport of [...parsed.imports, ...parsed.delayImports]) {
      const dependency = rawImport.toLowerCase();
      if (windowsUcrtDll.test(dependency)) continue;
      if (dependency === "postgres.exe") {
        if (current.kind === "lib" && hasPostgresExe) continue;
        throw new Error(
          `Personal runtime ${current.relativePath} imports postgres.exe, which is only valid for staged PostgreSQL loadable modules when postgres.exe is staged.`,
        );
      }
      const binName = binDlls.get(dependency);
      if (binName) {
        if (!stagedBinDlls.has(dependency)) {
          stagedBinDlls.add(dependency);
          const relativePath = `${prefix}/bin/${binName}`;
          const diskPath = path.join(staging, ...relativePath.split("/"));
          await stageFile(path.join(source, "bin", binName), diskPath);
          artifacts.push({ mode: "code", path: relativePath });
          queue.push({ kind: "bin", relativePath, diskPath });
        }
        continue;
      }
      if (windowsSystemDlls.has(dependency)) continue;
      throw new Error(
        `Personal runtime ${current.relativePath} imports ${dependency}, which is neither in PostgreSQL bin/ nor an allowed Windows system DLL.`,
      );
    }
  }

  return { artifacts, modules: stagedModules };
}

/**
 * Re-parse every staged Windows PostgreSQL PE file and prove its static and delay-load imports are
 * closed over the bundle's `bin/` directory, `postgres.exe` (for `lib/` modules only), UCRT, and
 * the exact System32 allowlist. Mirrors {@link assertLinuxLibraryClosure}.
 */
export async function assertWindowsLibraryClosure(
  staging: string,
  artifacts: readonly StagedArtifact[],
  prefix: string,
  readImports: (file: string) => Promise<PeImports> | PeImports,
): Promise<void> {
  const binPrefix = `${prefix}/bin/`;
  const libPrefix = `${prefix}/lib/`;
  const stagedBinDlls = new Set<string>();
  let hasPostgresExe = false;

  for (const artifact of artifacts) {
    if (!artifact.path.startsWith(binPrefix)) continue;
    const name = path.posix.basename(artifact.path).toLowerCase();
    if (artifact.mode === "executable" && name === "postgres.exe") hasPostgresExe = true;
    if (artifact.mode !== "code" || !name.endsWith(".dll")) continue;
    if (stagedBinDlls.has(name))
      throw new Error(`Personal runtime has case-colliding Windows PostgreSQL DLL ${name}.`);
    if (isWindowsSystemDll(name))
      throw new Error(
        `Personal runtime ${artifact.path} collides with an allowed Windows system DLL.`,
      );
    stagedBinDlls.add(name);
  }

  for (const artifact of artifacts) {
    if (!artifact.path.startsWith(`${prefix}/`) || artifact.mode === "data") continue;
    if (!/\.(?:exe|dll)$/iu.test(artifact.path)) continue;
    const isLibModule = artifact.path.startsWith(libPrefix);
    const isBinProgram = artifact.path.startsWith(binPrefix);
    if (!isLibModule && !isBinProgram)
      throw new Error(`Unexpected Windows PostgreSQL PE location: ${artifact.path}.`);
    const parsed = await readImports(path.join(staging, ...artifact.path.split("/")));
    for (const rawImport of [...parsed.imports, ...parsed.delayImports]) {
      const dependency = rawImport.toLowerCase();
      if (windowsUcrtDll.test(dependency)) continue;
      if (dependency === "postgres.exe") {
        if (isLibModule && hasPostgresExe) continue;
        throw new Error(
          `Personal runtime ${artifact.path} imports postgres.exe, which is only valid for staged PostgreSQL loadable modules when postgres.exe is staged.`,
        );
      }
      if (stagedBinDlls.has(dependency)) continue;
      if (windowsSystemDlls.has(dependency)) continue;
      throw new Error(
        `Personal runtime ${artifact.path} imports ${dependency}, which is neither staged in ${prefix}/bin/ nor an allowed Windows system DLL.`,
      );
    }
  }
}

/**
 * Keep only Windows `share/extension` entries whose `.control` file's `$libdir/<module>` actually
 * ships in `lib/` (for PostgreSQL 18, `plpgsql`, matching macOS and Linux so
 * `pg_available_extensions` never advertises broken contrib extensions).
 */
async function stageWindowsPostgresExtensions(
  sourceDirectory: string,
  staging: string,
  relativePrefix: string,
  stagedModules: ReadonlySet<string>,
): Promise<readonly StagedArtifact[]> {
  const entries = (await readdir(sourceDirectory, { withFileTypes: true })).filter(
    (entry) => !entry.isSymbolicLink() && entry.isFile(),
  );
  const keptExtensions = new Set<string>();
  for (const entry of entries) {
    const lower = entry.name.toLowerCase();
    if (!lower.endsWith(".control") || lower.includes("--")) continue;
    const content = await readFile(path.join(sourceDirectory, entry.name), "utf8");
    const match = extensionModulePathnamePattern.exec(content);
    const pathname = match?.[1] ?? match?.[2] ?? match?.[3];
    if (!pathname?.startsWith("$libdir/")) continue;
    const moduleName = parseLibdirModuleName(
      pathname.slice("$libdir/".length),
      `${relativePrefix}/${entry.name}`,
    );
    if (stagedModules.has(moduleName)) keptExtensions.add(lower.slice(0, -".control".length));
  }
  if (!keptExtensions.has("plpgsql"))
    throw new Error("Windows PostgreSQL share/extension is missing a staged plpgsql.control.");

  const artifacts: StagedArtifact[] = [];
  for (const entry of entries) {
    const lower = entry.name.toLowerCase();
    let keep = false;
    for (const extension of keptExtensions) {
      if (
        lower === `${extension}.control` ||
        (lower.startsWith(`${extension}--`) &&
          (lower.endsWith(".sql") || lower.endsWith(".control")))
      ) {
        keep = true;
        break;
      }
    }
    if (!keep) continue;
    const relative = `${relativePrefix}/${entry.name}`;
    await stageFile(
      path.join(sourceDirectory, entry.name),
      path.join(staging, ...relative.split("/")),
    );
    artifacts.push({ mode: "data", path: relative });
  }
  return artifacts;
}

/** Verify every `$libdir/*` and `MODULE_PATHNAME` reference in staged Windows `share/` resolves. */
async function assertWindowsShareModuleReferences(
  staging: string,
  artifacts: readonly StagedArtifact[],
  prefix: string,
  stagedModules: ReadonlySet<string>,
): Promise<void> {
  const sharePrefix = `${prefix}/share/`;
  const extensionPrefix = `${prefix}/share/extension/`;
  const timezonePrefix = `${prefix}/share/timezone/`;
  const extensionModules = new Map<string, string>();

  for (const artifact of artifacts) {
    if (!artifact.path.startsWith(extensionPrefix)) continue;
    const lower = path.posix.basename(artifact.path).toLowerCase();
    if (!lower.endsWith(".control") || lower.includes("--")) continue;
    const content = await readFile(path.join(staging, ...artifact.path.split("/")), "utf8");
    const match = extensionModulePathnamePattern.exec(content);
    const pathname = match?.[1] ?? match?.[2] ?? match?.[3];
    if (!pathname?.startsWith("$libdir/")) continue;
    const moduleName = parseLibdirModuleName(pathname.slice("$libdir/".length), artifact.path);
    extensionModules.set(lower.slice(0, -".control".length), moduleName);
  }

  for (const artifact of artifacts) {
    if (!artifact.path.startsWith(sharePrefix) || artifact.path.startsWith(timezonePrefix))
      continue;
    const content = await readFile(path.join(staging, ...artifact.path.split("/")), "utf8");
    for (const match of content.matchAll(postgresLibdirPattern)) {
      const moduleName = parseLibdirModuleName(match[1]!, artifact.path);
      if (!stagedModules.has(moduleName))
        throw new Error(
          `Windows PostgreSQL share asset ${artifact.path} references $libdir/${moduleName}, which is not staged in ${prefix}/lib/.`,
        );
    }
    if (content.includes("MODULE_PATHNAME")) {
      if (!artifact.path.startsWith(extensionPrefix))
        throw new Error(
          `Windows PostgreSQL share asset ${artifact.path} uses MODULE_PATHNAME outside share/extension/.`,
        );
      const extensionName = path.posix.basename(artifact.path).split("--", 1)[0]!.toLowerCase();
      const moduleName = extensionModules.get(extensionName);
      if (!moduleName || !stagedModules.has(moduleName))
        throw new Error(
          `Windows PostgreSQL extension script ${artifact.path} uses MODULE_PATHNAME without a staged module.`,
        );
    }
  }
}

/** What the dynamic loader reads from one ELF file. */
export interface ElfDynamic {
  readonly needed: readonly string[];
  readonly soname: string | null;
  /** RUNPATH, else RPATH, entries in order. */
  readonly runpath: readonly string[];
}

/** Parse `readelf --wide --dynamic`; a file with no dynamic section needs nothing. */
export function parseElfDynamic(output: string): ElfDynamic {
  const needed: string[] = [];
  let soname: string | null = null;
  let runpath: string[] | null = null;
  let rpath: string[] = [];
  for (const line of output.split("\n")) {
    const match = /\((NEEDED|SONAME|RUNPATH|RPATH)\)\s+[^[]*\[([^\]]*)\]/u.exec(line);
    if (!match) continue;
    const [, tag, value = ""] = match;
    if (tag === "NEEDED") needed.push(value);
    else if (tag === "SONAME") soname = value;
    else if (tag === "RUNPATH") runpath = value.split(":").filter(Boolean);
    else rpath = value.split(":").filter(Boolean);
  }
  return { needed, soname, runpath: runpath ?? rpath };
}

async function readElfDynamic(file: string): Promise<ElfDynamic> {
  // readelf reads either release architecture without executing the file.
  return parseElfDynamic(
    await capture("readelf", ["--wide", "--dynamic", file], repositoryRoot, 30_000, {
      LC_ALL: "C",
    }),
  );
}

const linuxSharedLibraryName = /\.so(?:\.[0-9]+)*$/u;

/**
 * The shared libraries of a Linux PostgreSQL `lib/` directory as the bundle names them. A
 * library is loaded by its SONAME (`libpq.so.5`), so each real file ships once under that name;
 * the versioned file name and the unversioned link-time alias are symbolic links to it, which a
 * release may not contain and the loader never asks for. A module without a SONAME
 * (`plpgsql.so`) keeps its own name, the one PostgreSQL loads it by.
 */
export async function linuxSharedLibraries(
  directory: string,
  readDynamic: (file: string) => Promise<ElfDynamic> = readElfDynamic,
): Promise<ReadonlyMap<string, string>> {
  const root = await realpath(directory);
  const libraries = new Map<string, string>();
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (!linuxSharedLibraryName.test(entry.name)) continue;
    const file = path.join(directory, entry.name);
    if (entry.isSymbolicLink()) {
      const target = await realpath(file).catch(() => null);
      if (!target || path.dirname(target) !== root || !(await lstat(target)).isFile())
        throw new Error(`PostgreSQL library ${entry.name} links outside its distribution.`);
      continue;
    }
    if (!entry.isFile()) continue;
    const name = (await readDynamic(file)).soname ?? entry.name;
    if (libraries.has(name)) throw new Error(`PostgreSQL distribution has more than one ${name}.`);
    libraries.set(name, file);
  }
  return libraries;
}

/** glibc's own libraries and zlib, which every desktop Linux the release supports installs. */
const linuxSystemLibraries =
  /^(?:libc\.so\.6|libm\.so\.6|libdl\.so\.2|libpthread\.so\.0|librt\.so\.1|libresolv\.so\.2|libutil\.so\.1|libz\.so\.1|ld-linux-(?:x86-64|aarch64)\.so\.[12])$/u;

/**
 * Every library a staged Linux PostgreSQL file needs is either a system library or one the
 * bundle ships in its `lib/`, found there through an `$ORIGIN`-relative run path, so the
 * staged server never loads a library from the build machine or a library path variable.
 */
export async function assertLinuxLibraryClosure(
  staging: string,
  artifacts: readonly StagedArtifact[],
  readDynamic: (file: string) => Promise<ElfDynamic> = readElfDynamic,
): Promise<void> {
  const libraryDirectories = new Map<string, Set<string>>();
  for (const artifact of artifacts) {
    if (artifact.mode !== "code" || !linuxSharedLibraryName.test(artifact.path)) continue;
    const directory = path.posix.dirname(artifact.path);
    const names = libraryDirectories.get(directory) ?? new Set<string>();
    names.add(path.posix.basename(artifact.path));
    libraryDirectories.set(directory, names);
  }
  for (const artifact of artifacts) {
    if (artifact.mode === "data") continue;
    const dynamic = await readDynamic(path.join(staging, ...artifact.path.split("/")));
    const origin = path.posix.dirname(artifact.path);
    const searched = dynamic.runpath
      .filter((entry) => /^\$(?:ORIGIN|\{ORIGIN\})(?:\/|$)/u.test(entry))
      .map((entry) => path.posix.normalize(entry.replace(/^\$(?:ORIGIN|\{ORIGIN\})/u, origin)));
    for (const library of dynamic.needed) {
      if (linuxSystemLibraries.test(library)) continue;
      if (searched.some((directory) => libraryDirectories.get(directory)?.has(library))) continue;
      throw new Error(
        `Personal runtime ${artifact.path} needs ${library}, which the bundle does not ship on its $ORIGIN run path.`,
      );
    }
  }
}

/**
 * Sign every Mach-O artifact with the release identity and the hardened runtime
 * before its digest is pinned. Packaging copies these exact bytes into the app
 * and re-verifies both the digest and the signature after signing, so an
 * artifact that is signed later would invalidate its own manifest.
 */
async function signMachOArtifacts(
  staging: string,
  artifacts: readonly StagedArtifact[],
  identity: string,
): Promise<void> {
  const interpreterEntitlements = path.join(
    desktopDirectory,
    "build",
    "entitlements.mac.personal-interpreter.plist",
  );
  // The harness runtimes are programs the Runner spawns, signed with the same
  // hardened-runtime exceptions needed by their JITs; exceptions
  // apply per executable, and none of these needs more than JIT.
  const harnessEntitlements = path.join(
    desktopDirectory,
    "build",
    "entitlements.mac.inherit.plist",
  );
  const inheritsRunnerSandbox = (artifactPath: string): boolean =>
    harnessCatalog.some((entry) => {
      if (!shipsHarnessRuntimeBytes(entry)) return false;
      const { runtime } = entry;
      return runtime.shape === "file"
        ? artifactPath === runtime.path
        : artifactPath.startsWith(`${runtime.treeRoot}/`);
    });
  const signable = [...artifacts].sort(
    (left, right) => right.path.split("/").length - left.path.split("/").length,
  );
  for (const artifact of signable) {
    const artifactPath = path.join(staging, ...artifact.path.split("/"));
    if (!(await isMachO(artifactPath))) continue;
    await setFileMode(artifactPath, 0o755);
    await run(
      "/usr/bin/codesign",
      [
        "--force",
        ...signingKeychainArguments(),
        "--sign",
        identity,
        ...personalRuntimeSigningOptions(identity),
        ...(artifact.path === `${layout.interpreter}` ||
        artifact.path === `${layout.interpreter}.exe`
          ? ["--entitlements", interpreterEntitlements]
          : /node_modules\/@cloudflare\/workerd-[^/]+\/bin\/workerd$/u.test(artifact.path)
            ? [
                "--entitlements",
                path.join(desktopDirectory, "build/entitlements.mac.workerd.plist"),
              ]
            : inheritsRunnerSandbox(artifact.path)
              ? ["--entitlements", harnessEntitlements]
              : []),
        artifactPath,
      ],
      repositoryRoot,
    );
  }
}

async function isMachO(filePath: string): Promise<boolean> {
  const handle = await open(filePath, "r");
  try {
    const header = Buffer.alloc(4);
    const { bytesRead } = await handle.read(header, 0, 4, 0);
    if (bytesRead < 4) return false;
    return [
      0xfe_ed_fa_ce, 0xfe_ed_fa_cf, 0xce_fa_ed_fe, 0xcf_fa_ed_fe, 0xca_fe_ba_be, 0xca_fe_ba_bf,
      0xbe_ba_fe_ca, 0xbf_ba_fe_ca,
    ].includes(header.readUInt32BE(0));
  } finally {
    await handle.close();
  }
}

async function assertNoExternalDarwinDependencies(
  staging: string,
  artifacts: readonly StagedArtifact[],
): Promise<void> {
  for (const artifact of artifacts) {
    const artifactPath = path.join(staging, ...artifact.path.split("/"));
    if (!(await isMachO(artifactPath))) continue;
    const output = await capture("/usr/bin/otool", ["-L", artifactPath], repositoryRoot);
    const dependencies = output
      .split("\n")
      .slice(1)
      .map((line) => line.trim().split(/\s+\(/u, 1)[0] ?? "")
      .filter(Boolean);
    for (const dependency of dependencies) {
      if (
        dependency.startsWith("/usr/lib/") ||
        dependency.startsWith("/System/Library/") ||
        dependency.startsWith("@loader_path/") ||
        dependency.startsWith("@executable_path/") ||
        dependency.startsWith("@rpath/")
      ) {
        continue;
      }
      throw new Error(
        `Personal runtime artifact ${artifact.path} depends on external macOS library ${dependency}.`,
      );
    }
  }
}

async function stageFile(source: string, destination: string): Promise<void> {
  const metadata = await lstat(source);
  if (!metadata.isFile() || metadata.isSymbolicLink()) {
    throw new Error(`Personal runtime input ${source} must be a real regular file.`);
  }
  await mkdir(path.dirname(destination), { mode: 0o700, recursive: true });
  await copyFile(source, destination);
  await setFileMode(destination, 0o644);
}

async function resolveInterpreterSource(
  source: string,
  targetOs: TargetOperatingSystem,
): Promise<string> {
  const metadata = await lstat(source);
  if (metadata.isDirectory()) {
    return targetOs === "win32" ? path.join(source, "node.exe") : path.join(source, "bin", "node");
  }
  return source;
}

async function workspaceVersion(relativeDirectory: string): Promise<string> {
  const manifest: unknown = JSON.parse(
    await readFile(path.join(repositoryRoot, relativeDirectory, "package.json"), "utf8"),
  );
  const version =
    typeof manifest === "object" && manifest !== null && "version" in manifest
      ? String((manifest as { version: unknown }).version)
      : "";
  if (!/^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(?:-[0-9A-Za-z.-]+)?$/u.test(version)) {
    throw new Error(`${relativeDirectory} does not declare a stable release version.`);
  }
  return version;
}

/**
 * Builds and signs `Opensteer Computer Use.app`.
 *
 * The Swift build script owns the bundle, its identifier and its signature —
 * including which designated requirement it compiles for the peer check — so
 * this only invokes it and passes the release identity along. A release build
 * refuses to continue without it; a developer build says what to run and goes
 * on, because a missing helper there means computer use is unavailable rather
 * than that the Personal runtime is broken.
 */
async function buildComputerUseHelper(signingIdentity: string | undefined): Promise<void> {
  const script = path.join(desktopDirectory, "scripts", "build-computer-use-helper.ts");
  if (!existsSync(script)) {
    if (process.env.OPENSTEER_DESKTOP_RELEASE === "1") {
      throw new Error(
        "scripts/build-computer-use-helper.ts is missing, so this release would ship no Computer use helper.",
      );
    }
    process.stderr.write(
      `${JSON.stringify({
        event: "personal-runtime.computer-use-helper.skipped",
        reason: "scripts/build-computer-use-helper.ts is not present in this checkout",
      })}\n`,
    );
    return;
  }
  const desktopRequire = createRequire(path.join(desktopDirectory, "package.json"));
  await run(
    process.execPath,
    [
      desktopRequire.resolve("tsx/cli"),
      script,
      ...(signingIdentity ? ["--sign", signingIdentity] : []),
    ],
    repositoryRoot,
  );
}

async function buildGo(options: {
  readonly linkerFlags?: readonly string[];
  readonly output: string;
  readonly sourceDirectory: string;
  readonly targetArch: TargetArchitecture;
  readonly targetOs: TargetOperatingSystem;
}): Promise<void> {
  await mkdir(path.dirname(options.output), { mode: 0o700, recursive: true });
  await run(
    "go",
    [
      "build",
      "-trimpath",
      `-ldflags=${[
        "-s",
        "-w",
        `-buildid=opensteer-native-fs-v1.8.0-${options.targetOs}-${options.targetArch}-production`,
        ...(options.targetOs === "darwin" ? ["-B", "gobuildid"] : []),
        ...(options.linkerFlags ?? []),
      ].join(" ")}`,
      "-o",
      options.output,
      ".",
    ],
    options.sourceDirectory,
    {
      CGO_ENABLED: "0",
      GOARCH: options.targetArch,
      GOOS: options.targetOs === "win32" ? "windows" : options.targetOs,
    },
  );
}

async function removeDirectory(directory: string): Promise<void> {
  // A finished bundle is read-only by design, so make it removable first.
  await allowOwnerWrites(directory).catch(() => undefined);
  await rm(directory, { force: true, recursive: true, maxRetries: 6, retryDelay: 250 });
}

async function renameDirectory(source: string, target: string): Promise<void> {
  // On Windows, Defender or teardown handles right after probing staged executables
  // can transiently reject directory renames with EPERM/EBUSY/EACCES.
  const maxAttempts = process.platform === "win32" ? 12 : 1;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      await rename(source, target);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      const retryable = code === "EPERM" || code === "EBUSY" || code === "EACCES";
      if (!retryable || attempt === maxAttempts) throw error;
      await new Promise((resolve) => setTimeout(resolve, Math.min(250 * attempt, 1_000)));
    }
  }
}

async function allowOwnerWrites(target: string): Promise<void> {
  const metadata = await lstat(target);
  if (metadata.isSymbolicLink()) return;
  await setFileMode(target, (metadata.mode & 0o7777) | 0o200);
  if (!metadata.isDirectory()) return;
  for (const entry of await readdir(target)) await allowOwnerWrites(path.join(target, entry));
}

/** pnpm's own JavaScript entrypoint under this Node: a `pnpm` shim would need a shell on Windows. */
async function runPnpm(arguments_: readonly string[]): Promise<void> {
  const [node, pnpm] = pnpmInvocation(process.env);
  await run(node, [pnpm, ...arguments_], repositoryRoot);
}

function targetOperatingSystem(): TargetOperatingSystem {
  const value = process.env.OPENSTEER_DESKTOP_TARGET_OS ?? platform();
  if (value === "darwin" || value === "linux" || value === "win32") return value;
  if (value === "windows") return "win32";
  throw new Error(`Unsupported Personal runtime operating system: ${value}`);
}

function targetArchitecture(): TargetArchitecture {
  const value = process.env.OPENSTEER_DESKTOP_TARGET_ARCH ?? arch();
  if (value === "arm64" || value === "aarch64") return "arm64";
  if (value === "x64" || value === "amd64" || value === "x86_64") return "amd64";
  throw new Error(`Unsupported Personal runtime architecture: ${value}`);
}

async function run(
  executable: string,
  arguments_: readonly string[],
  cwd: string,
  environment: Readonly<Record<string, string>> = {},
): Promise<void> {
  await new Promise<void>((resolvePromise, rejectPromise) => {
    const child = spawn(executable, [...arguments_], {
      cwd,
      env: { ...process.env, ...environment },
      shell: false,
      stdio: "inherit",
    });
    child.once("error", rejectPromise);
    child.once("exit", (code, signal) => {
      if (code === 0) resolvePromise();
      else rejectPromise(new Error(`${executable} failed (${signal ?? `exit ${code}`}).`));
    });
  });
}

async function capture(
  executable: string,
  arguments_: readonly string[],
  cwd: string,
  timeoutMs?: number,
  environment: Readonly<Record<string, string>> = {},
): Promise<string> {
  return await new Promise<string>((resolvePromise, rejectPromise) => {
    const child = spawn(executable, [...arguments_], {
      cwd,
      env: { ...process.env, ...environment },
      shell: false,
      stdio: ["ignore", "pipe", "inherit"],
      ...(timeoutMs === undefined ? {} : { timeout: timeoutMs, killSignal: "SIGKILL" }),
    });
    let output = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      output += chunk;
    });
    child.once("error", rejectPromise);
    child.once("close", (code, signal) => {
      if (code === 0) resolvePromise(output.trim());
      else rejectPromise(new Error(`${executable} failed (${signal ?? `exit ${code}`}).`));
    });
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
