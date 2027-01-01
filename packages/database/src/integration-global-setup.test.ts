import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TestProject } from "vitest/node";
import setup from "./integration-global-setup.test-support.js";

const pg = vi.hoisted(() => ({ endFails: false }));
vi.mock("./test-database-admin.test-support.js", () => ({
  createTestDatabaseRun: async (
    _urls: unknown,
    options: { cleaned: (cleaned: boolean) => void; recorded: (run: unknown) => void },
  ) => {
    const templates = {
      run: "0000000000000000",
      host: "postgres://fixture/host_template",
      controlPlane: "postgres://fixture/control_template",
    };
    options.recorded(templates);
    return {
      templates,
      create: async (_authority: string, name: string) => `postgres://fixture/${name}`,
      cleanup: async () => {
        if (pg.endFails) throw new Error("pool end failed");
        options.cleaned(true);
      },
    };
  },
  ownedDatabases: () => [],
}));

/*
 * Ways the integration teardown can let a broken run exit 0, because Vitest
 * reports a global teardown error without failing the process:
 * - database cleanup throws outside the drop failures it already reports;
 * - the lock-order teardown throws before it judges the graph (see
 *   lock-order-global-setup.test.ts).
 * And what it leaves behind: a passing run nobody asked for evidence fills the
 * temporary folder with lock graphs of up to 170 MB, while a failed run or one with
 * a trace path of its own must keep every file.
 */
describe("integration database teardown", () => {
  const names = [
    "OPENSTEER_TEST_DATABASE_URL",
    "OPENSTEER_CONTROL_PLANE_TEST_DATABASE_URL",
    "OPENSTEER_TEST_DATABASE_TEMPLATES",
    "OPENSTEER_LOCK_ORDER_TRACE",
    "OPENSTEER_LOCK_ORDER_TRACE_DIRECTORY",
    "OPENSTEER_LOCK_ORDER_MODE",
  ] as const;
  const inherited = Object.fromEntries(names.map((name) => [name, process.env[name]]));

  beforeEach(() => {
    for (const name of names) delete process.env[name];
    process.env.OPENSTEER_TEST_DATABASE_URL = "postgres://test:test@127.0.0.1:1/opensteer";
    process.env.OPENSTEER_CONTROL_PLANE_TEST_DATABASE_URL =
      "postgres://test:test@127.0.0.1:1/opensteer_control_plane";
  });

  afterEach(() => {
    pg.endFails = false;
    process.exitCode = undefined;
    const trace = process.env.OPENSTEER_LOCK_ORDER_TRACE;
    if (trace) rmSync(dirname(trace), { force: true, recursive: true });
    for (const name of names) {
      if (inherited[name] === undefined) delete process.env[name];
      else process.env[name] = inherited[name];
    }
  });

  async function started(violations: readonly string[] = []) {
    const project = {
      config: { maxWorkers: 1, pool: "forks", isolate: true, retry: 0 },
      provide: () => {},
      vitest: { state: { getFilepaths: () => [] } },
    } as unknown as TestProject;
    const teardown = await setup(project);
    const worker = join(process.env.OPENSTEER_LOCK_ORDER_TRACE_DIRECTORY!, "worker-1.jsonl");
    writeFileSync(
      worker,
      [
        { type: "file-start", file: "/fixture.ts", worker: "1" },
        ...violations.map((message) => ({ type: "violation", message })),
        { type: "file-end", file: "/fixture.ts", worker: "1" },
      ]
        .map((line) => JSON.stringify(line))
        .join("\n") + "\n",
    );
    return { teardown, trace: process.env.OPENSTEER_LOCK_ORDER_TRACE!, worker };
  }

  function expectEvidence(trace: string): void {
    expect(existsSync(trace + ".graph.json")).toBe(true);
    expect(existsSync(trace + ".databases.json")).toBe(true);
  }

  it("fails the process and keeps the evidence when database cleanup throws", async () => {
    const { teardown, trace } = await started();
    pg.endFails = true;

    await expect(teardown()).rejects.toThrow("pool end failed");
    expect(process.exitCode).toBe(1);
    expectEvidence(trace);
  });

  it("leaves nothing in the temporary folder after a passing run", async () => {
    const { teardown, trace } = await started();

    await teardown();

    expect(process.exitCode).toBeUndefined();
    expect(existsSync(dirname(trace))).toBe(false);
  });

  it("keeps the evidence of a run whose tests failed", async () => {
    const { teardown, trace } = await started();
    // Vitest sets this for a failed test before it tears the run down.
    process.exitCode = 1;

    await teardown();

    expectEvidence(trace);
  });

  it("keeps the original lock failure evidence without duplicating the raw trace", async () => {
    process.env.OPENSTEER_LOCK_ORDER_MODE = "enforce";
    const { teardown, trace, worker } = await started(["threads -> workspaces"]);
    const original = readFileSync(worker, "utf8");

    await expect(teardown()).rejects.toThrow(/1 rank\/order violations/u);

    expect(process.exitCode).toBe(1);
    expectEvidence(trace);
    expect(readFileSync(worker, "utf8")).toBe(original);
    expect(existsSync(trace)).toBe(false);
  });

  it("keeps the evidence of a run that only records", async () => {
    process.env.OPENSTEER_LOCK_ORDER_MODE = "record";
    const { teardown, trace, worker } = await started(["threads -> workspaces"]);

    await teardown();

    expectEvidence(trace);
    expect(readFileSync(trace, "utf8")).toBe(readFileSync(worker, "utf8"));
  });

  it("keeps the evidence of a passing run that was given a trace path", async () => {
    const directory = mkdtempSync(join(tmpdir(), "opensteer-asked-trace-"));
    process.env.OPENSTEER_LOCK_ORDER_TRACE = join(directory, "locks.jsonl");
    const { teardown, trace, worker } = await started();

    await teardown();

    expect(dirname(trace)).toBe(directory);
    expectEvidence(trace);
    expect(readFileSync(trace, "utf8")).toBe(readFileSync(worker, "utf8"));
  });
});
