import { randomUUID } from "node:crypto";
import { appendFileSync, readFileSync } from "node:fs";
import { access, mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { basename, join, relative, resolve } from "node:path";
import { homedir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { parse } from "yaml";
import { z } from "zod";
import { holdCheckoutWrites } from "@opensteer/shared/kernelLock";
import { lockOrderMode } from "@opensteer/shared/lockOrderMode";
import { integrationBudgetMs, integrationWorkers } from "../.github/scripts/ci-sharding.mjs";
import { formatFailureSummary } from "./ci-inventory-reporter.js";
import { builtProcessSupervisor } from "./process-supervisor-path.js";
import { CommandTimeoutError, runBounded } from "./command-runner.js";
import {
  invalidateIntegrationBundles,
  prepareIntegrationBundle,
} from "./integration-runner-build.js";
import { contractSchema, runRecordsDirectory, runRecordVariable } from "./run-record.js";

const databaseImageSchema = z.object({
  services: z.object({
    postgres: z.object({ image: z.string().regex(/^postgres:[^@]+@sha256:[a-f0-9]{64}$/u) }),
  }),
});

export function assertDockerBindSource(source: string, sharedPaths: readonly string[]): void {
  if (
    sharedPaths.some((root) => {
      const suffix = relative(root, source);
      return (
        suffix === "" || (suffix !== ".." && !suffix.startsWith("../") && !suffix.startsWith("/"))
      );
    })
  )
    return;
  throw new Error(
    `Docker bind source ${source} is outside the Docker VM's shared paths (${sharedPaths.join(", ")}). Put the checkout under a shared home directory or add its parent to the VM's file sharing before running integration tests.`,
  );
}

/** Read the VM's host sharing configuration before builds or docker create. */
async function requireSharedDatabaseFixture(
  root: string,
  environment: NodeJS.ProcessEnv,
  home: string,
): Promise<void> {
  if (process.platform !== "darwin") return;
  const json = async (file: string) => JSON.parse(await readFile(file, "utf8")) as unknown;
  const source = await realpath(resolve(root, "deploy/compose/init-test-databases.sql"));
  if (environment.DOCKER_HOST && !environment.DOCKER_HOST.startsWith("unix:"))
    throw new Error(
      `Cannot verify Docker VM shared paths for ${environment.DOCKER_HOST}; use local Docker or explicit test database URLs.`,
    );
  let context = environment.DOCKER_CONTEXT;
  if (!context) {
    try {
      context = z
        .object({ currentContext: z.string().optional() })
        .parse(
          await json(join(environment.DOCKER_CONFIG ?? join(home, ".docker"), "config.json")),
        ).currentContext;
    } catch {
      /* Default Docker Desktop context. */
    }
  }
  if (context && !["default", "desktop-linux"].includes(context) && !context.startsWith("colima"))
    throw new Error(
      `Cannot verify shared paths for Docker context ${context}; use a local Docker Desktop/Colima context or explicit test database URLs.`,
    );
  let sharedPaths: string[];
  if (context?.startsWith("colima") || environment.DOCKER_HOST?.includes("/.colima/")) {
    const profile = context?.startsWith("colima-") ? context.slice(7) : "default";
    if (!/^[\w-]+$/u.test(profile))
      throw new Error("Cannot determine Colima profile for Docker bind mount preflight");
    const config = z
      .object({ mounts: z.array(z.object({ location: z.string() })).optional() })
      .parse(
        parse(
          await readFile(
            join(environment.COLIMA_HOME ?? join(home, ".colima"), profile, "colima.yaml"),
            "utf8",
          ),
        ),
      );
    sharedPaths = config.mounts?.length
      ? config.mounts.map((mount) => mount.location.replace(/^~(?=\/|$)|^\$HOME(?=\/|$)/u, home))
      : [home];
  } else if (environment.DOCKER_HOST && !environment.DOCKER_HOST.startsWith("unix:")) {
    throw new Error(
      `Cannot verify Docker VM shared paths for ${environment.DOCKER_HOST}; use local Docker or explicit test database URLs.`,
    );
  } else {
    sharedPaths = [home];
    for (const filename of ["settings-store.json", "settings.json"]) {
      try {
        const settings = z
          .object({
            filesharingDirectories: z.array(z.string()).optional(),
            fileSharingDirectories: z.array(z.string()).optional(),
          })
          .parse(await json(join(home, "Library/Group Containers/group.com.docker", filename)));
        const paths = settings.filesharingDirectories ?? settings.fileSharingDirectories;
        if (paths) {
          sharedPaths = paths;
          break;
        }
      } catch {
        /* Without settings, only home is known to be shared. */
      }
    }
  }
  const canonical = await Promise.all(
    sharedPaths.map(async (folder) => realpath(folder).catch(() => resolve(folder))),
  );
  assertDockerBindSource(source, canonical);
}

interface CommandOptions {
  readonly cwd?: string;
  readonly environment?: NodeJS.ProcessEnv;
  readonly inherit?: boolean;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
}

type CommandRunner = (
  command: string,
  arguments_: readonly string[],
  options?: CommandOptions,
) => Promise<string>;

export interface IntegrationTestOptions {
  readonly signal?: AbortSignal;
  /** The Vitest configuration naming the suite; the integration suite by default. */
  readonly config?: string;
  readonly environment?: NodeJS.ProcessEnv;
  readonly packageManager?: string;
  readonly repositoryRoot?: string;
  /** The home whose Docker sharing settings the macOS preflight reads; the user's by default. */
  readonly home?: string;
  readonly runCommand?: CommandRunner;
  /** Passed to Vitest after the configuration, such as a `-t` name filter. */
  readonly vitestArguments?: readonly string[];
  /** Runs under the launcher's signal handling, before it starts a database. */
  readonly prepare?: (signal: AbortSignal) => Promise<void>;
  /** The run-record attempt this run's Vitest child, teardown and envelope write into. */
  readonly record?: {
    readonly directory: string;
    readonly contract: z.infer<typeof contractSchema>;
    readonly filtered: boolean;
  };
}

/**
 * Outputs the integration suite drives, each built from the current source
 * while the launcher holds the checkout's outputs: a missing one fails a fresh
 * checkout, and a stale one puts old bytes under a new proof. A lifecycle hook
 * would run before that hold. They build side by side, but for one that reads
 * another's output (`after`).
 */
export const integrationPrerequisites = [
  // The file of the framework a Host reads, without the package's declarations.
  {
    filter: "apps",
    script: "build:runtime",
    output: "packages/plugin-engine/apps/dist/runtime.json",
  },
  {
    filter: "@opensteer/host",
    script: "build",
    output: "apps/host/dist/plugin-engine.js",
    after: "apps build:runtime",
  },
  {
    filter: "@opensteer/host",
    script: "build:plugin-bridge",
    output: "apps/host/node_modules/.cache/plugin-engine-bridge.json",
    after: "apps build:runtime",
  },
  {
    filter: "@opensteer/browser-runtime",
    script: "build",
    output: "apps/browser-runtime/dist/main.js",
  },
  {
    filter: "@opensteer/runner",
    script: "build:native-fs:test",
    output: "apps/runner/native-fs-helper/opensteer-native-fs-test",
  },
  {
    filter: "@opensteer/runner",
    script: "build:integration",
    output: "apps/runner/dist-integration/recovery-runner.test-support.js",
    bundle: "recovery",
  },
  // The production build, in a directory of its own: tests that start real Runner processes
  // start this, where transpiling the source cost each start several CPU-seconds.
  {
    filter: "@opensteer/runner",
    script: "build:integration:runner",
    output: "apps/runner/dist-integration-runner/main.js",
    bundle: "runner",
  },
  // The worker shares a chunk with main.js, so only the bundle build produces its shipped bytes.
  {
    filter: "@opensteer/desktop",
    script: "build:bundles",
    output: "apps/desktop/dist/runner-worker.js",
    bundle: "desktop",
  },
  {
    filter: "@opensteer/desktop",
    script: "build:process-supervisor",
    output: relative(
      resolve(import.meta.dirname, ".."),
      builtProcessSupervisor(resolve(import.meta.dirname, "..")),
    ),
  },
] as const;

async function buildPrerequisites(
  root: string,
  packageManager: string,
  run: CommandRunner,
  signal: AbortSignal,
): Promise<void> {
  await invalidateIntegrationBundles(root);
  const pending: Awaited<ReturnType<typeof prepareIntegrationBundle>>[] = [];
  // The first failure stops the other builds; all of them have ended before it is thrown.
  const failed = new AbortController();
  const either = AbortSignal.any([signal, failed.signal]);
  const builds = new Map<string, Promise<void>>();
  try {
    for (const prerequisite of integrationPrerequisites) {
      const build = async () => {
        if ("after" in prerequisite) await builds.get(prerequisite.after);
        either.throwIfAborted();
        if ("bundle" in prerequisite)
          pending.push(await prepareIntegrationBundle(root, prerequisite.bundle, either));
        await run(
          process.execPath,
          [packageManager, "--filter", prerequisite.filter, prerequisite.script],
          {
            cwd: root,
            inherit: true,
            signal: either,
            timeoutMs: 300_000,
          },
        );
      };
      const name = `${prerequisite.filter} ${prerequisite.script}`;
      builds.set(
        name,
        build().catch((error: unknown) => failed.abort(error)),
      );
    }
    await Promise.all(builds.values());
    either.throwIfAborted();
    const missing = [];
    for (const prerequisite of integrationPrerequisites) {
      try {
        await access(resolve(root, prerequisite.output));
      } catch {
        missing.push(prerequisite);
      }
    }
    if (missing.length)
      throw new Error(
        "The integration suite needs build outputs that its builds did not produce:\n" +
          missing
            .map(({ output, filter, script }) => `  ${output}: pnpm --filter ${filter} ${script}`)
            .join("\n"),
      );
    for (const build of pending) await build.publish();
  } catch (error) {
    await invalidateIntegrationBundles(root);
    throw error;
  }
}

export async function runIntegrationTests(options: IntegrationTestOptions = {}): Promise<void> {
  const environment = options.environment ?? process.env;
  const packageManager = options.packageManager ?? environment.npm_execpath;
  if (!packageManager) {
    throw new Error("pnpm did not provide npm_execpath to the integration-test launcher.");
  }

  explicitIntegrationDatabases(environment);
  const explicitHostDatabaseUrl = environment.OPENSTEER_TEST_DATABASE_URL;
  const explicitControlPlaneDatabaseUrl = environment.OPENSTEER_CONTROL_PLANE_TEST_DATABASE_URL;

  const repositoryRoot = resolve(options.repositoryRoot ?? resolve(import.meta.dirname, ".."));
  if (!explicitHostDatabaseUrl)
    await requireSharedDatabaseFixture(repositoryRoot, environment, options.home ?? homedir());
  const run = options.runCommand ?? runCommand;
  const stop = new AbortController();
  const cancel = () => stop.abort(options.signal?.reason);
  options.signal?.addEventListener("abort", cancel, { once: true });
  if (options.signal?.aborted) cancel();
  const signals = { SIGINT: 130, SIGTERM: 143, SIGHUP: 129 } as const;
  let interrupted: string | undefined;
  const handlers = Object.entries(signals).map(([signal, exitCode]) => {
    const handler = () => {
      if (stop.signal.aborted) return;
      interrupted = signal;
      process.exitCode = exitCode;
      stop.abort(new Error(`Integration tests interrupted by ${signal}`));
    };
    process.on(signal, handler);
    return { signal, handler };
  });
  let container: string | undefined;
  let exit: { code: number | null; signal: string | null } = { code: null, signal: null };
  let cleanup: { ok: boolean; error?: string } = { ok: true };
  let suiteStarted = false;
  let launcherError: string | undefined;
  if (options.record) await mkdir(options.record.directory, { recursive: true, mode: 0o700 });

  try {
    stop.signal.throwIfAborted();
    await options.prepare?.(stop.signal);
    let hostDatabaseUrl = explicitHostDatabaseUrl;
    let controlPlaneDatabaseUrl = explicitControlPlaneDatabaseUrl;
    if (!hostDatabaseUrl) {
      const started = performance.now();
      const composeFile = resolve(repositoryRoot, "deploy", "compose", "compose.yaml");
      const image = databaseImageSchema.parse(parse(await readFile(composeFile, "utf8"))).services
        .postgres.image;
      stop.signal.throwIfAborted();
      // Finish creation before observing cancellation so teardown always has its owner ID.
      container = z
        .string()
        .regex(/^[a-f0-9]{64}$/u)
        .parse(
          (
            await run(
              "docker",
              [
                "create",
                "--name",
                `opensteer-integration-${randomUUID()}`,
                "--publish",
                "127.0.0.1::5432",
                "--tmpfs",
                "/var/lib/postgresql",
                "--env",
                "POSTGRES_DB=opensteer",
                "--env",
                "POSTGRES_USER=opensteer",
                "--env",
                "POSTGRES_PASSWORD=opensteer",
                "--mount",
                `type=bind,src=${resolve(repositoryRoot, "deploy/compose/init-test-databases.sql")},dst=/docker-entrypoint-initdb.d/10-opensteer-test-databases.sql,readonly`,
                image,
                // Files run in parallel and several empty a whole Home schema in one statement,
                // each object a lock: the default table (64 a transaction) no longer holds them.
                "-c",
                "max_locks_per_transaction=512",
                // PostgreSQL turns to one plan for any values only after some sends of a kept
                // statement. A statement that such a plan does not fit fails here at its first.
                "-c",
                "plan_cache_mode=force_generic_plan",
              ],
              { cwd: repositoryRoot },
            )
          ).trim(),
        );
      stop.signal.throwIfAborted();
      await run("docker", ["start", container], { cwd: repositoryRoot });
      const deadline = performance.now() + 60_000;
      while (true) {
        stop.signal.throwIfAborted();
        try {
          // Over TCP: the image's own start-up server listens on its socket only.
          await run(
            "docker",
            [
              "exec",
              container,
              "pg_isready",
              "-t",
              "2",
              "-h",
              "127.0.0.1",
              "-U",
              "opensteer",
              "-d",
              "opensteer",
            ],
            { signal: stop.signal, timeoutMs: 5_000 },
          );
          break;
        } catch (error) {
          stop.signal.throwIfAborted();
          const state = ["inspect", "--format", "{{.State.Running}}", container];
          const running = (await run("docker", state, { signal: stop.signal })).trim() === "true";
          if (!running || performance.now() >= deadline)
            throw new Error(
              `Integration PostgreSQL ${container} ${running ? "did not accept connections in 60 s" : "stopped while starting"}: ${error instanceof Error ? error.message : String(error)}`,
              { cause: error },
            );
        }
        await delay(100, undefined, { signal: stop.signal });
      }
      const address = z
        .string()
        .regex(/^127\.0\.0\.1:\d+$/u)
        .parse((await run("docker", ["port", container, "5432/tcp"])).trim());
      hostDatabaseUrl = `postgres://opensteer:opensteer@${address}/opensteer`;
      controlPlaneDatabaseUrl = `postgres://opensteer:opensteer@${address}/opensteer_control_plane`;
      console.info(
        `Integration PostgreSQL: ${container} at ${address}; ready in ${((performance.now() - started) / 1_000).toFixed(2)}s`,
      );
    }
    suiteStarted = true;
    const budgetMs = integrationSuiteBudgetMs(options, environment, repositoryRoot);
    await run(
      process.execPath,
      [
        packageManager,
        "exec",
        "vitest",
        "run",
        "--config",
        options.config ?? "vitest.integration.config.ts",
        ...(options.vitestArguments ?? []),
        ...(options.record && options.vitestArguments?.some(namesReporter)
          ? [`--reporter=./${runRecordReporter}`]
          : []),
      ],
      {
        cwd: repositoryRoot,
        environment: {
          ...environment,
          OPENSTEER_TEST_DATABASE_URL: hostDatabaseUrl,
          OPENSTEER_CONTROL_PLANE_TEST_DATABASE_URL: controlPlaneDatabaseUrl,
          ...(options.record ? { [runRecordVariable]: options.record.directory } : {}),
        },
        inherit: true,
        signal: stop.signal,
        timeoutMs: budgetMs,
      },
    ).then(
      () => (exit = { code: 0, signal: null }),
      (error: unknown) => {
        const status = error as { exitCode?: unknown; signal?: unknown };
        exit = {
          code: typeof status.exitCode === "number" ? status.exitCode : null,
          signal: interrupted ?? (typeof status.signal === "string" ? status.signal : null),
        };
        if (!(error instanceof CommandTimeoutError)) throw error;
        const running = options.record ? stillRunning(options.record.directory) : undefined;
        if (running?.length && environment.GITHUB_STEP_SUMMARY)
          appendFileSync(
            environment.GITHUB_STEP_SUMMARY,
            formatFailureSummary({
              lane: "integration",
              failedFiles: running,
              heading: `Integration files still running when the suite passed its ${Math.round(budgetMs / 1_000)} s bound`,
            }),
          );
        throw new CommandTimeoutError(
          `The suite passed its ${Math.round(budgetMs / 1_000)} s bound (derived from the planned files' recorded durations); its process group was stopped. ${
            !running
              ? "No test file had started: Vitest hung starting or in global setup."
              : running.length
                ? `Still running: ${running.join(", ")}.`
                : "No test file was running: Vitest hung between files or in teardown."
          }`,
          { cause: error },
        );
      },
    );
  } catch (error) {
    if (!suiteStarted) {
      launcherError = error instanceof Error ? error.message : String(error);
      exit = {
        code: typeof process.exitCode === "number" ? process.exitCode : 1,
        signal: interrupted ?? null,
      };
    }
    throw error;
  } finally {
    try {
      if (container)
        await run("docker", ["rm", "--force", "--volumes", container], { inherit: true }).catch(
          (error: unknown) => {
            cleanup = { ok: false, error: error instanceof Error ? error.message : String(error) };
            throw error;
          },
        );
    } finally {
      for (const { signal, handler } of handlers) process.removeListener(signal, handler);
      options.signal?.removeEventListener("abort", cancel);
      // Written last, after the child exited and cleanup finished.
      if (options.record)
        await writeFile(
          join(options.record.directory, "envelope.json"),
          JSON.stringify(
            {
              attempt: basename(options.record.directory),
              contract: options.record.contract,
              argv: options.vitestArguments ?? [],
              filtered: options.record.filtered,
              exit,
              cleanup,
              ...(launcherError !== undefined ? { launcherError } : {}),
            },
            null,
            2,
          ) + "\n",
          { mode: 0o600 },
        );
    }
  }
  stop.signal.throwIfAborted();
}

async function requireDocker(run: CommandRunner) {
  try {
    await run("docker", ["info", "--format", "{{.ServerVersion}}"]);
  } catch (error) {
    throw new Error(
      `Docker is unavailable for the suite's database (${error instanceof Error ? error.message : String(error)}). Start Docker, or set both OPENSTEER_TEST_DATABASE_URL and OPENSTEER_CONTROL_PLANE_TEST_DATABASE_URL.`,
      { cause: error },
    );
  }
}

async function runCommand(
  command: string,
  arguments_: readonly string[],
  options: CommandOptions = {},
): Promise<string> {
  return runBounded(command, arguments_, {
    ...(options.cwd ? { cwd: options.cwd } : {}),
    ...(options.environment ? { env: options.environment } : {}),
    ...(options.inherit !== undefined ? { inheritOutput: options.inherit } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
    timeoutMs: options.timeoutMs ?? 60_000,
  });
}

/**
 * How long the Vitest child may run. The integration suite's bound comes from its planned files
 * (the files named, sharded as `--shard` asks; every recorded file when none is named) and their
 * recorded durations, and CI's integration job leaves room for it (ci-timeouts.test.mjs). A
 * `--config` suite is bounded by its own per-test timeouts: the Agent Phone soak runs for a day.
 * OPENSTEER_INTEGRATION_TIMEOUT_MS overrides both.
 */
export function integrationSuiteBudgetMs(
  options: Pick<IntegrationTestOptions, "config" | "vitestArguments">,
  environment: NodeJS.ProcessEnv,
  repositoryRoot: string,
): number {
  const override = Number(environment.OPENSTEER_INTEGRATION_TIMEOUT_MS);
  if (Number.isSafeInteger(override) && override > 0) return override;
  if (options.config && options.config !== "vitest.integration.config.ts") return 2_147_483_647;
  const durations = (
    JSON.parse(readFileSync(join(repositoryRoot, ".github/scripts/ci-durations.json"), "utf8")) as {
      integration: Record<string, number>;
    }
  ).integration;
  const vitestArguments = options.vitestArguments ?? [];
  const files = vitestArguments
    .filter((argument) => /\.integration\.test\.tsx?$/u.test(argument))
    .map((file) => file.replace(/^\.\//u, ""));
  const shardArgument = vitestArguments
    .map((argument, index) =>
      argument === "--shard" ? vitestArguments[index + 1] : /^--shard=(.+)$/u.exec(argument)?.[1],
    )
    .find(Boolean);
  const [index, count] = (shardArgument ?? "").split("/").map(Number);
  return integrationBudgetMs(files.length ? files : Object.keys(durations), durations, {
    ...(index && count ? { shard: { index, count } } : {}),
    ci: Boolean(environment.CI),
    workers: requestedWorkers(vitestArguments),
  });
}

/** How many files at once the Vitest arguments ask for; the config's count when they say nothing. */
function requestedWorkers(vitestArguments: readonly string[]): number {
  let workers = integrationWorkers;
  for (const [index, argument] of vitestArguments.entries()) {
    if (argument === "--no-file-parallelism" || argument === "--fileParallelism=false") return 1;
    const value =
      argument === "--maxWorkers"
        ? vitestArguments[index + 1]
        : /^--maxWorkers=(.+)$/u.exec(argument)?.[1];
    const count = Number(value);
    if (Number.isSafeInteger(count) && count > 0) workers = Math.min(workers, count);
  }
  return workers;
}

/** `--reporter` on the command line replaces the configuration's reporters, the record's too. */
const namesReporter = (argument: string) => /^--reporters?(?:=|$)/u.test(argument);
const runRecordReporter = "packages/database/src/run-record.test-support.ts";

/** Files the run record's reporter saw start and not end, longest-running first; none if none started. */
function stillRunning(directory: string): string[] | undefined {
  let log: string;
  try {
    log = readFileSync(join(directory, "running.jsonl"), "utf8");
  } catch {
    return undefined;
  }
  const started = new Map<string, number>();
  for (const line of log.split("\n")) {
    // A line cut short by the stop is skipped.
    const entry = (() => {
      try {
        return JSON.parse(line) as { file?: unknown; event?: unknown; at?: unknown };
      } catch {
        return undefined;
      }
    })();
    if (typeof entry?.file !== "string") continue;
    if (entry.event === "start") started.set(entry.file, Number(entry.at));
    else started.delete(entry.file);
  }
  return [...started].sort((a, b) => a[1] - b[1]).map(([file]) => file);
}

export function integrationTestArguments(arguments_: readonly string[]): Pick<
  IntegrationLaunchOptions,
  "config" | "preflight" | "vitestArguments"
> & {
  readonly help?: true;
} {
  let rest = arguments_[0] === "--" ? arguments_.slice(1) : arguments_;
  const flags: { preflight?: true; help?: true } = {};
  for (;;) {
    if (rest[0] === "--preflight") flags.preflight = true;
    else if (rest[0] === "--help" || rest[0] === "-h") flags.help = true;
    else break;
    rest = rest.slice(1);
  }
  if (rest[0] !== "--config") return { ...flags, vitestArguments: rest };
  const config = rest[1];
  if (!config) throw new Error("--config needs a Vitest configuration file.");
  const vitestArguments = rest.slice(rest[2] === "--" ? 3 : 2);
  // Package scripts prepend --config. Standalone help must exit before starting PostgreSQL.
  if (
    vitestArguments.length === 1 &&
    (vitestArguments[0] === "--help" || vitestArguments[0] === "-h")
  )
    return { ...flags, config, help: true, vitestArguments: [] };
  return { ...flags, config, vitestArguments };
}

export interface IntegrationLaunchOptions extends IntegrationTestOptions {
  /** Stops at the first failure (`--bail=1`); never reads or writes proof. */
  readonly preflight?: boolean;
  /** Where run records go; one attempt directory per run, under the SHA. */
  readonly recordsDirectory?: string;
  /** Holds the checkout's build outputs while the launcher builds them and the suite runs. */
  readonly holdOutputs?: () => Promise<{ release(): void }>;
  readonly run?: typeof runBounded;
}

/** Runs every requested suite; CI owns qualification of the commit. */
export async function testIntegration(options: IntegrationLaunchOptions = {}): Promise<void> {
  const environment = options.environment ?? process.env;
  lockOrderMode(environment);
  const root = resolve(options.repositoryRoot ?? resolve(import.meta.dirname, ".."));
  const packageManager = options.packageManager ?? environment.npm_execpath;
  if (!explicitIntegrationDatabases(environment)) {
    await requireSharedDatabaseFixture(root, environment, options.home ?? homedir());
    await requireDocker(options.runCommand ?? runCommand);
  }
  const run = options.run ?? runBounded;
  const sourceRevision = (await run("git", ["rev-parse", "HEAD"], { cwd: root })).trim();
  const contract = {
    identity: { sourceRevision },
    suite: "integration",
    recipe: ["pnpm test:integration"],
    inputs: { "lock-order": lockOrderMode(environment) },
  };
  const directory =
    environment.OPENSTEER_RUN_RECORD_ATTEMPT ??
    join(
      options.recordsDirectory ?? runRecordsDirectory,
      sourceRevision,
      `${new Date().toISOString().replace(/[-:.]/gu, "")}-${randomUUID().slice(0, 8)}`,
    );
  process.stdout.write(`Integration run record: ${directory}\n`);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const outputs = !options.config && packageManager ? await options.holdOutputs?.() : undefined;
  try {
    await runIntegrationTests({
      ...options,
      record: {
        directory,
        contract,
        filtered: Boolean(options.config || options.vitestArguments?.length || options.preflight),
      },
      ...(options.preflight
        ? { vitestArguments: [...(options.vitestArguments ?? []), "--bail=1"] }
        : {}),
      ...(options.config || !packageManager
        ? {}
        : {
            prepare: (signal: AbortSignal) =>
              buildPrerequisites(root, packageManager, options.runCommand ?? runCommand, signal),
          }),
    });
  } finally {
    outputs?.release();
  }
}

/** Caller-owned test servers require both database URLs. */
export function explicitIntegrationDatabases(
  environment: NodeJS.ProcessEnv = process.env,
): boolean {
  const host = Boolean(environment.OPENSTEER_TEST_DATABASE_URL);
  if (host !== Boolean(environment.OPENSTEER_CONTROL_PLANE_TEST_DATABASE_URL))
    throw new Error(
      "Set both OPENSTEER_TEST_DATABASE_URL and OPENSTEER_CONTROL_PLANE_TEST_DATABASE_URL, or neither.",
    );
  return host;
}

export const integrationUsage = `Usage: pnpm test:integration [--preflight] [--config FILE] [--] [VITEST ARGUMENTS...]

Runs a database-backed Vitest suite, the integration suite by default. Never run these
suites with bare Vitest: their global setup needs the databases this launcher provides.
  1. Builds the integration suite's prerequisites from the current source, holding the
     checkout's build outputs until the run ends (not for --config suites).
  2. Starts a disposable PostgreSQL in Docker (data on tmpfs, removed afterwards), unless
     both database URLs below are set. On macOS the checkout must be in a folder Docker
     Desktop or Colima shares with its VM (the home folder by default).
  3. Runs Vitest, bounded by the planned files' recorded durations
     (.github/scripts/ci-durations.json): three times their predicted time on a developer's
     machine, half again in CI, plus two minutes. Past the bound it stops Vitest and names the
     files still running.
Each run writes a run record under ~/.local/state/opensteer/run-records/<commit>/; its path
is printed first.

Examples:
  OPENSTEER_LOCK_ORDER_MODE=enforce pnpm test:integration -- tests/plugin-engine.integration.test.ts
  pnpm test:integration -- apps/host/src/agents/run-recovery.integration.test.ts -t "recovers"
  pnpm test:integration                      every integration file (CI runs it in shards)

These package scripts run other suites through this launcher:
  pnpm test:agent-phone        --config vitest.device.config.ts (a real phone or emulator)
  pnpm test:agent-phone:soak   --config vitest.soak.config.ts (runs for hours)
  pnpm test:engines            --config vitest.engines.config.ts (the shipped engines, for real)
A --config suite is bounded by its own per-test timeouts, not by recorded durations.
Agent Phone suites uninstall the test apps and change accessibility settings. Reserve the
device named by ANDROID_SERIAL for one suite at a time, or leave it unset to use an emulator.

Options:
  --preflight     Stop at the first failure (Vitest --bail=1). Proves nothing; for a quick look.
  --config FILE   The Vitest configuration of another database-backed suite.
  -h, --help      Show this help.
Everything after the options (and after a -- separator) goes to Vitest: files, -t, --shard.

Environment:
  OPENSTEER_LOCK_ORDER_MODE    off (default): fail only on deadlocks and serialization
                               failures; enforce (CI): also on lock-order violations and
                               cycles; record: keep every acquisition, for diagnosis.
  OPENSTEER_TEST_DATABASE_URL and OPENSTEER_CONTROL_PLANE_TEST_DATABASE_URL
                               Your own Host and Control Plane PostgreSQL servers instead of
                               Docker. Set both or neither.
  OPENSTEER_INTEGRATION_TIMEOUT_MS
                               Replaces the bound on Vitest, for example while debugging.
`;

const entry = process.argv[1];
if (entry && import.meta.url === pathToFileURL(entry).href) {
  const arguments_ = process.argv.slice(2);
  const { help, ...launch } = integrationTestArguments(arguments_);
  if (help) {
    process.stdout.write(integrationUsage);
    process.exit(0);
  }
  const options = {
    purpose: ["pnpm", process.env.npm_lifecycle_event ?? "test:integration", ...arguments_].join(
      " ",
    ),
  };
  void testIntegration({
    ...launch,
    holdOutputs: () => holdCheckoutWrites(resolve(import.meta.dirname, ".."), options),
  }).catch((error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode ||= 1;
  });
}
