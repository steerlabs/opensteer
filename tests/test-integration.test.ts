import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, describe, expect, it, vi } from "vitest";
import type { TestModule } from "vitest/node";
import { z } from "zod";
import { formatFailureSummary, localReproCommand } from "../scripts/ci-inventory-reporter.js";
import { CommandTimeoutError, runBounded } from "../scripts/command-runner.js";
import {
  integrationPrerequisites,
  integrationSuiteBudgetMs,
  integrationTestArguments,
  runIntegrationTests,
  assertDockerBindSource,
} from "../scripts/test-integration.js";
import { runRecordVariable } from "../scripts/run-record.js";
import type { RunRecordReporter } from "../packages/database/src/run-record.test-support.js";
import { integrationBudgetMs, integrationWorkers } from "../.github/scripts/ci-sharding.mjs";
import integrationConfig from "../vitest.integration.config.js";

const ownedRoots: string[] = [];
afterAll(() => Promise.all(ownedRoots.map((root) => rm(root, { recursive: true, force: true }))));

/** A home whose Docker Desktop shares `root`, so no case reads this machine's sharing settings. */
async function sharingHome(root: string): Promise<string> {
  const home = await mkdtemp(join(tmpdir(), "opensteer-integration-home-"));
  ownedRoots.push(home);
  const settings = join(home, "Library/Group Containers/group.com.docker");
  await mkdir(settings, { recursive: true });
  await writeFile(
    join(settings, "settings-store.json"),
    JSON.stringify({ filesharingDirectories: [await realpath(root)] }),
  );
  return home;
}
/** A run with its own databases, a 5 s bound and its record in `directory`. */
const boundRun = (directory: string, environment: NodeJS.ProcessEnv = {}) => ({
  environment: {
    OPENSTEER_CONTROL_PLANE_TEST_DATABASE_URL: "postgres://cp.example/test",
    OPENSTEER_TEST_DATABASE_URL: "postgres://host.example/test",
    OPENSTEER_INTEGRATION_TIMEOUT_MS: "5000",
    ...environment,
  },
  packageManager: "/test/pnpm.cjs",
  repositoryRoot: resolve(import.meta.dirname, ".."),
  record: {
    directory,
    contract: {
      identity: { sourceRevision: "a".repeat(40) },
      suite: "integration",
      recipe: ["pnpm test:integration"],
      inputs: { "lock-order": "enforce" },
    },
    filtered: true,
  },
});
describe("integration-test launcher", () => {
  it.each(["--help", "-h"])("handles %s after a package script's preset config", (flag) => {
    const preset = ["--config", "vitest.device.config.ts"];
    for (const separator of [[], ["--"]]) {
      expect(integrationTestArguments([...preset, ...separator, flag])).toEqual({
        config: "vitest.device.config.ts",
        help: true,
        vitestArguments: [],
      });
      expect(integrationTestArguments([...preset, ...separator, "-t", flag])).toEqual({
        config: "vitest.device.config.ts",
        vitestArguments: ["-t", flag],
      });
    }
  });

  it("rejects an unshared bind source before Docker and respects path boundaries", () => {
    expect(() =>
      assertDockerBindSource("/private/var/folders/rerun/init.sql", ["/Users/person"]),
    ).toThrow(/outside.*shared paths/u);
    expect(() =>
      assertDockerBindSource("/Users/person/shared-else/init.sql", ["/Users/person/shared"]),
    ).toThrow(/outside.*shared paths/u);
    expect(() =>
      assertDockerBindSource("/Users/person/.local/state/reruns/init.sql", ["/Users/person"]),
    ).not.toThrow();
  });
  it("starts and removes its disposable PostgreSQL when no external database is configured", async () => {
    const commands: Array<{
      readonly command: string;
      readonly arguments_: readonly string[];
      readonly environment?: NodeJS.ProcessEnv;
    }> = [];
    const runCommand = vi.fn(
      async (
        command: string,
        arguments_: readonly string[],
        options?: { readonly environment?: NodeJS.ProcessEnv },
      ) => {
        commands.push({
          command,
          arguments_,
          ...(options?.environment ? { environment: options.environment } : {}),
        });
        if (arguments_[0] === "create") return "a".repeat(64);
        if (arguments_[0] === "port") return "127.0.0.1:49152\n";
        return "";
      },
    );

    await runIntegrationTests({
      environment: {},
      home: await sharingHome(resolve(import.meta.dirname, "..")),
      packageManager: "/test/pnpm.cjs",
      repositoryRoot: resolve(import.meta.dirname, ".."),
      runCommand,
    });

    expect(commands.map(({ arguments_ }) => arguments_[0])).toEqual([
      "create",
      "start",
      "exec",
      "port",
      "/test/pnpm.cjs",
      "rm",
    ]);
    const create = commands[0]!.arguments_;
    expect(create[create.indexOf("--name") + 1]).toMatch(/^opensteer-integration-[a-f0-9-]{36}$/);
    expect(create[create.indexOf("--publish") + 1]).toBe("127.0.0.1::5432");
    // The image, then the server's own settings: a lock table large enough for files that drop
    // their schema at the same time, and plans that have to fit any values.
    expect(create.at(-5)).toMatch(/^postgres:18-alpine@sha256:[a-f0-9]{64}$/);
    expect(create.slice(-4)).toEqual([
      "-c",
      "max_locks_per_transaction=512",
      "-c",
      "plan_cache_mode=force_generic_plan",
    ]);
    // Over TCP: the image's start-up server answers on its socket before the databases exist.
    expect(commands[2]?.arguments_.join(" ")).toContain("pg_isready -t 2 -h 127.0.0.1 ");
    // Docker would repeat a health check for as long as the container lives.
    expect(create.filter((argument) => argument.startsWith("--health"))).toEqual([]);
    expect(commands.at(-1)?.arguments_).toEqual(["rm", "--force", "--volumes", "a".repeat(64)]);
    expect(commands[4]?.environment).toMatchObject({
      OPENSTEER_CONTROL_PLANE_TEST_DATABASE_URL:
        "postgres://opensteer:opensteer@127.0.0.1:49152/opensteer_control_plane",
      OPENSTEER_TEST_DATABASE_URL: "postgres://opensteer:opensteer@127.0.0.1:49152/opensteer",
    });
  });

  it("runs another database-backed suite with its own Vitest arguments", async () => {
    const commands: string[] = [];
    await runIntegrationTests({
      ...integrationTestArguments(["--config", "vitest.engines.config.ts", "--", "-t", "Codex"]),
      environment: {
        OPENSTEER_CONTROL_PLANE_TEST_DATABASE_URL: "postgres://cp.example/test",
        OPENSTEER_TEST_DATABASE_URL: "postgres://host.example/test",
      },
      packageManager: "/test/pnpm.cjs",
      repositoryRoot: resolve(import.meta.dirname, ".."),
      runCommand: async (_command, arguments_) => {
        commands.push(arguments_.join(" "));
        return "";
      },
    });

    expect(commands).toEqual([
      "/test/pnpm.cjs exec vitest run --config vitest.engines.config.ts -t Codex",
    ]);
    expect(integrationTestArguments(["--", "-t", "Claude"])).toEqual({
      vitestArguments: ["-t", "Claude"],
    });
    expect(integrationTestArguments(["--", "--preflight", "tests/a.integration.test.ts"])).toEqual({
      preflight: true,
      vitestArguments: ["tests/a.integration.test.ts"],
    });
    expect(
      integrationTestArguments([
        "--preflight",
        "--config",
        "vitest.engines.config.ts",
        "--",
        "-t",
        "x",
      ]),
    ).toEqual({
      preflight: true,
      config: "vitest.engines.config.ts",
      vitestArguments: ["-t", "x"],
    });
    expect(() => integrationTestArguments(["--config"])).toThrow("--config needs");
    expect(integrationTestArguments(["--help"])).toEqual({ help: true, vitestArguments: [] });
    expect(integrationTestArguments(["--", "--preflight", "-h"])).toEqual({
      preflight: true,
      help: true,
      vitestArguments: [],
    });
    // A test name is Vitest's, not a request for the launcher's help.
    expect(integrationTestArguments(["--", "tests/scripts-help.test.ts", "-t", "--help"])).toEqual({
      vitestArguments: ["tests/scripts-help.test.ts", "-t", "--help"],
    });
  });

  it("uses an explicit database pair without invoking Docker", async () => {
    const commands: Array<{ command: string; environment?: NodeJS.ProcessEnv }> = [];
    await runIntegrationTests({
      environment: {
        OPENSTEER_CONTROL_PLANE_TEST_DATABASE_URL: "postgres://cp.example/test",
        OPENSTEER_TEST_DATABASE_URL: "postgres://host.example/test",
      },
      packageManager: "/test/pnpm.cjs",
      repositoryRoot: resolve(import.meta.dirname, ".."),
      runCommand: async (command, _arguments, options) => {
        commands.push({
          command,
          ...(options?.environment ? { environment: options.environment } : {}),
        });
        return "";
      },
    });

    expect(commands).toHaveLength(1);
    expect(commands[0]).toMatchObject({ command: process.execPath });
    expect(commands[0]?.environment).toMatchObject({
      OPENSTEER_CONTROL_PLANE_TEST_DATABASE_URL: "postgres://cp.example/test",
      OPENSTEER_TEST_DATABASE_URL: "postgres://host.example/test",
    });
  });

  it("requires external Host and control-plane database URLs as one authority pair", async () => {
    await expect(
      runIntegrationTests({
        environment: { OPENSTEER_TEST_DATABASE_URL: "postgres://host.example/test" },
        packageManager: "/test/pnpm.cjs",
        runCommand: vi.fn(),
      }),
    ).rejects.toThrow(/Set both OPENSTEER_TEST_DATABASE_URL/);
  });

  const startingDatabase = async (attempts: number, running: string) => {
    const asked: string[] = [];
    let refused = attempts;
    const run = runIntegrationTests({
      environment: {},
      home: await sharingHome(resolve(import.meta.dirname, "..")),
      packageManager: "/test/pnpm.cjs",
      repositoryRoot: resolve(import.meta.dirname, ".."),
      runCommand: async (_command, arguments_) => {
        asked.push(arguments_[0]!);
        if (arguments_[0] === "create") return "c".repeat(64);
        if (arguments_[0] === "exec" && refused-- > 0) throw new Error("no response");
        if (arguments_[0] === "inspect") return running;
        if (arguments_[0] === "port") return "127.0.0.1:49154";
        return "";
      },
    });
    return { asked, run };
  };

  it("asks a starting database again until it answers, and not after that", async () => {
    const { asked, run } = await startingDatabase(2, "true\n");
    await run;
    expect(asked.filter((step) => step !== "inspect")).toEqual([
      "create",
      "start",
      "exec",
      "exec",
      "exec",
      "port",
      "/test/pnpm.cjs",
      "rm",
    ]);
  });

  it("says at once why a database that stopped while starting gave no answer", async () => {
    const { asked, run } = await startingDatabase(1, "false\n");
    await expect(run).rejects.toThrow(/stopped while starting: no response/);
    expect(asked).toEqual(["create", "start", "exec", "inspect", "rm"]);
  });

  it("removes the disposable database even when the suite fails", async () => {
    const commands: string[] = [];
    await expect(
      runIntegrationTests({
        environment: {},
        home: await sharingHome(resolve(import.meta.dirname, "..")),
        packageManager: "/test/pnpm.cjs",
        repositoryRoot: resolve(import.meta.dirname, ".."),
        runCommand: async (command, arguments_) => {
          commands.push(`${command} ${arguments_.join(" ")}`);
          if (command === process.execPath) throw new Error("test failure");
          if (arguments_[0] === "create") return "b".repeat(64);
          if (arguments_[0] === "port") return "127.0.0.1:49153";
          return "";
        },
      }),
    ).rejects.toThrow("test failure");

    expect(commands.at(-1)).toBe(`docker rm --force --volumes ${"b".repeat(64)}`);
  });

  it("builds every app output an integration test reads before the suite runs", async () => {
    // Missing, the output fails a fresh checkout; stale, it puts old bytes under a new proof.
    const root = resolve(import.meta.dirname, "..");
    const manifest = z.object({ name: z.string(), scripts: z.record(z.string(), z.string()) });
    const read = async (file: string) =>
      manifest.parse(JSON.parse(await readFile(join(root, file), "utf8")));
    // pnpm runs a lifecycle hook before the launcher holds the checkout's outputs.
    expect((await read("package.json")).scripts["pretest:integration"]).toBeUndefined();
    const tests = (
      await runBounded("git", ["ls-files", "*.integration.test.ts", "*.integration.test.tsx"], {
        cwd: root,
      })
    )
      .split("\n")
      .filter(Boolean);
    const apps = new Set<string>();
    for (const test of tests)
      for (const [, app] of (await readFile(join(root, test), "utf8")).matchAll(
        /apps\/([\w-]+)\/dist\//gu,
      ))
        apps.add(app!);
    // Today: the desktop runner worker, which local Runner startup launches.
    expect(apps.size).toBeGreaterThan(0);
    for (const app of apps) {
      const { name, scripts } = await read(`apps/${app}/package.json`);
      const script = integrationPrerequisites.find(({ filter }) => filter === name)?.script;
      expect(script, `the launcher must build ${name}`).toBeDefined();
      expect(scripts[script!]).toMatch(/^tsup /u);
    }
  });

  it("bounds the integration suite by its planned files' recorded durations", () => {
    const root = resolve(import.meta.dirname, "..");
    const durations = (
      JSON.parse(readFileSync(join(root, ".github/scripts/ci-durations.json"), "utf8")) as {
        integration: Record<string, number>;
      }
    ).integration;
    const file = "apps/host/src/agents/run-recovery.integration.test.ts";
    // Three times the file's recorded time locally, plus two minutes.
    expect(integrationSuiteBudgetMs({ vitestArguments: [`./${file}`] }, {}, root)).toBe(
      3 * durations[file]! + 120_000,
    );
    // In CI, the shard `--shard` names out of every recorded file, half again.
    expect(
      integrationSuiteBudgetMs({ vitestArguments: ["--shard=2/6"] }, { CI: "true" }, root),
    ).toBe(
      integrationBudgetMs(Object.keys(durations), durations, {
        shard: { index: 2, count: 6 },
        ci: true,
      }),
    );
    // Fewer workers than the config's take longer: one at a time is the sum of the files.
    expect(integrationConfig.test?.maxWorkers).toBe(integrationWorkers);
    const pair = [file, "packages/database/src/plugin-unification-migration.integration.test.ts"];
    const serial = 3 * pair.reduce((sum, name) => sum + durations[name]!, 0) + 120_000;
    for (const flag of [["--maxWorkers=1"], ["--maxWorkers", "1"], ["--no-file-parallelism"]])
      expect(integrationSuiteBudgetMs({ vitestArguments: [...pair, ...flag] }, {}, root)).toBe(
        serial,
      );
    expect(integrationSuiteBudgetMs({ vitestArguments: pair }, {}, root)).toBeLessThan(serial);
    // A --config suite keeps its own per-test bounds; the soak runs for a day.
    expect(integrationSuiteBudgetMs({ config: "vitest.soak.config.ts" }, {}, root)).toBe(
      2_147_483_647,
    );
    expect(integrationSuiteBudgetMs({}, { OPENSTEER_INTEGRATION_TIMEOUT_MS: "42000" }, root)).toBe(
      42_000,
    );
  });

  it("names the files still running and how to rerun them when the suite passes its bound", async () => {
    const work = await mkdtemp(join(tmpdir(), "opensteer-integration-bound-"));
    ownedRoots.push(work);
    const summaryPath = join(work, "summary.md");
    const directory = join(work, "record");
    await expect(
      runIntegrationTests({
        ...boundRun(directory, { GITHUB_STEP_SUMMARY: summaryPath }),
        runCommand: async (_command, _arguments, options) => {
          expect(options?.timeoutMs).toBe(5_000);
          await writeFile(
            join(directory, "running.jsonl"),
            [
              { event: "start", file: "tests/finished.integration.test.ts", at: 1 },
              { event: "start", file: "tests/hung.integration.test.ts", at: 2 },
              { event: "end", file: "tests/finished.integration.test.ts", at: 3 },
            ]
              .map((entry) => JSON.stringify(entry))
              .join("\n") + '\n{"event":"sta',
          );
          throw new CommandTimeoutError("vitest exceeded its deadline (5000 ms)");
        },
      }),
    ).rejects.toThrow(/5 s bound.*Still running: tests\/hung\.integration\.test\.ts\./u);
    const summary = await readFile(summaryPath, "utf8");
    expect(summary).toContain(
      "OPENSTEER_LOCK_ORDER_MODE=enforce pnpm test:integration -- tests/hung.integration.test.ts",
    );
    expect(summary).not.toContain("finished");
  });

  it.each([
    ["No test file had started", undefined],
    [
      "No test file was running",
      `${JSON.stringify({ event: "start", file: "a", at: 1 })}\n${JSON.stringify({ event: "end", file: "a", at: 2 })}\n`,
    ],
  ])("says %s when that is so", async (expected, log) => {
    const directory = await mkdtemp(join(tmpdir(), "opensteer-integration-bound-"));
    ownedRoots.push(directory);
    await expect(
      runIntegrationTests({
        ...boundRun(directory),
        runCommand: async () => {
          if (log) await writeFile(join(directory, "running.jsonl"), log);
          throw new CommandTimeoutError("vitest exceeded its deadline (5000 ms)");
        },
      }),
    ).rejects.toThrow(expected);
  });

  it("keeps the log of running files when the command line names other reporters", async () => {
    const work = await mkdtemp(join(tmpdir(), "opensteer-integration-reporters-"));
    ownedRoots.push(work);
    const root = resolve(import.meta.dirname, "..");
    const launched = async (vitestArguments: readonly string[]) => {
      let command: readonly string[] = [];
      await runIntegrationTests({
        ...boundRun(join(work, "record")),
        vitestArguments,
        runCommand: async (_command, arguments_) => {
          command = arguments_;
          return "";
        },
      });
      return command.filter((argument) => argument.startsWith("--reporter="));
    };
    // The configuration's own reporters already keep it.
    expect(await launched(["--shard=1/12"])).toEqual([]);
    const reporters = await launched(["--reporter=default"]);
    expect(reporters).toHaveLength(2);
    // Vitest makes the module's default export without arguments.
    const added = reporters.find((reporter) => reporter !== "--reporter=default")!;
    const { default: Reporter } = (await import(
      pathToFileURL(resolve(root, added.replace("--reporter=", ""))).href
    )) as { default: new () => RunRecordReporter };
    vi.stubEnv(runRecordVariable, join(work, "attempt"));
    try {
      const reporter = new Reporter();
      const module = { moduleId: join(process.cwd(), "tests/one.integration.test.ts") };
      await reporter.onTestModuleStart(module as TestModule);
      await reporter.onTestModuleEnd(module as TestModule);
      await reporter.onTestRunEnd([], [], "passed");
    } finally {
      vi.unstubAllEnvs();
    }
    // It cannot tell whether the other reporters failed, so it must not say that the run is complete.
    expect(await readdir(join(work, "attempt"))).toEqual(["running.jsonl"]);
    const log = await readFile(join(work, "attempt", "running.jsonl"), "utf8");
    expect(
      log
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as unknown),
    ).toMatchObject([
      { event: "start", file: "tests/one.integration.test.ts" },
      { event: "end", file: "tests/one.integration.test.ts" },
    ]);
  });

  it("formats exact local repro commands for every CI test lane", () => {
    expect(localReproCommand("tests", ["packages/a/foo.test.ts"])).toBe(
      "pnpm exec vitest run packages/a/foo.test.ts",
    );
    expect(localReproCommand("integration", ["tests/a.integration.test.ts"])).toBe(
      "OPENSTEER_LOCK_ORDER_MODE=enforce pnpm test:integration -- tests/a.integration.test.ts",
    );
    expect(localReproCommand("browser", ["tests/browser-repl.test.ts"])).toBe(
      "pnpm test:browser tests/browser-repl.test.ts",
    );
    expect(localReproCommand("windows", ["tests/win.windows.test.ts"])).toBe(
      "pnpm exec vitest run --config vitest.windows.config.ts tests/win.windows.test.ts",
    );
    const md = formatFailureSummary({
      lane: "tests",
      shard: 2,
      total: 4,
      failedFiles: ["b.test.ts", "a.test.ts", "a.test.ts"],
    });
    expect(md).toContain("### Failed tests files (shard 2/4)");
    expect(md).toContain("pnpm exec vitest run a.test.ts b.test.ts");
  });
});
