import { build as bundle } from "esbuild";
import { resolve } from "node:path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { Home, fixture } from "./home.ts";

// Every test here drives a real workerd child: the unit default assumes in-process work.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 60_000 });

const home = new Home();
const plugin = "stateless";
const init = { plugin, user: "u1" };
const host = {
  async json<T = unknown>(path: string, options: RequestInit & { user: string }) {
    const { user, ...request } = options;
    return (await home.decode(await home.request(path, request, { plugin, user }))) as T;
  },
};
const latest = () => home.reports.findLast((item) => item.plugin === plugin);
const completed = (id: string) =>
  vi.waitFor(
    async () => {
      expect(
        (await home.rows(plugin, "SELECT count(*) FROM steps WHERE run='" + id + "'"))[0]?.[0],
      ).toBe(2);
      expect(latest()?.report.nextWakeAt).toBeNull();
    },
    { timeout: 4000 },
  );
beforeAll(async () => {
  await home.worker.start();
  await home.stage(plugin, await fixture(plugin));
});
afterAll(() => home.worker.stop());

it("runs a multi-statement migration once, in a transaction, and reports", async () => {
  expect((await home.install(plugin)).migrated.applied).toEqual([[1, "init"]]);
  expect(home.reports.some((item) => item.source === "migrate")).toBe(true);
  const build = home.builds.get(plugin)!;
  expect((await home.control("/__host/prepare", { build }, { plugin })).migrated.applied).toEqual(
    [],
  );
});

it("guards the bridge, rolls back abandoned and idle transactions and preserves SQL values", async () => {
  const { outputFiles } = await bundle({
    entryPoints: [resolve(import.meta.dirname, "bridge.ts")],
    bundle: true,
    format: "esm",
    target: "es2023",
    external: ["cloudflare:workers"],
    write: false,
  });
  await home.stageModule("bridge", outputFiles[0]!.text);
  const value = await home.decode(await home.request("/check", {}, { plugin: "bridge" }));
  expect(value["savepoints"]).toBe("committed");
  expect(value["afterSavepoints"]).toEqual([1, 3, 5, 30]);
  expect(value["failedStatement"]).toMatchObject({
    ok: false,
    error: { message: expect.stringContaining("no_such_table") },
  });
  expect(value["failedBatch"]).toMatchObject({ ok: false });
  expect(value["guard"]).toContain("transaction open");
  expect(value["openAfter"]).toBe(0);
  expect(value["rollback"]).toBe("rolledBack");
  expect(value["afterRollback"]).toEqual([1, 3, 5, 30]);
  expect(value["openWhileAbandoned"]).toBe(1);
  expect(value["abandoned"]).toContain("TransactionAborted");
  expect(value["abandonedEndMs"]).toBeLessThan(1_000);
  expect(value["afterAbandoned"]).toEqual([1, 3, 5, 30]);
  expect(value["afterEnd"]).toContain("has ended");
  expect(value["idle"]).toContain("TransactionAborted");
  expect(value["idleMs"]).toBeGreaterThanOrEqual(300);
  expect(value["idleMs"]).toBeLessThan(5_000);
  expect(value["afterIdle"]).toEqual([1, 3, 5, 30]);
  expect(value["values"]).toEqual([
    [100, { bytes: [0, 1, 2, 254, 255] }, "blob"],
    [101, null, "null"],
    [102, 1.5, "real"],
    [103, "text ✓", "text"],
  ]);
  expect(value["rowsWritten"]).toBe(4);
});

it("round-trips blobs, nulls and numbers through Effect's SqlClient", async () => {
  const bytes = [0, 1, 127, 128, 255];
  expect(
    await host.json("/items", {
      method: "POST",
      user: "u1",
      body: JSON.stringify({ label: "blob", bytes, amount: 1.25 }),
    }),
  ).toEqual({
    label: "blob",
    amount: 1.25,
    returned: bytes,
    read: bytes,
    isBytes: true,
    kind: "blob",
  });
  expect(
    await host.json("/items", {
      method: "POST",
      user: "u1",
      body: JSON.stringify({ label: "empty", bytes: null, amount: null }),
    }),
  ).toEqual({
    label: "empty",
    amount: null,
    returned: null,
    read: null,
    isBytes: true,
    kind: "null",
  });
});

it("commits, rolls back and nests transactions with savepoints", async () => {
  const committed = await host.json<Array<string>>("/txn/commit", { method: "POST", user: "u1" });
  expect(committed).toEqual(expect.arrayContaining(["commit-a", "commit-b"]));
  const rolled = await host.json<Array<string>>("/txn/rollback", { method: "POST", user: "u1" });
  expect(rolled).not.toContain("rolled-back");
  const nested = await host.json<Array<string>>("/txn/nested", { method: "POST", user: "u1" });
  expect(nested).toEqual(
    expect.arrayContaining(["outer", "inner-kept", "after-failed-statement:SqlError"]),
  );
  expect(nested).not.toContain("inner-undone");
  expect(nested).not.toContain("deep-undone");
});

it("opens a savepoint after a failed statement in its transaction, and commits it", async () => {
  const labels = await host.json<Array<string>>("/txn/recover", { method: "POST", user: "u1" });
  expect(labels).toEqual(expect.arrayContaining(["recover-outer", "recover-nested"]));
  const after = await host.json<Array<string>>("/txn/commit", { method: "POST", user: "u1" });
  expect(after).toEqual(expect.arrayContaining(["recover-outer", "recover-nested"]));
});

it("interrupts a handler at its first-response deadline and still reports", async () => {
  const interrupted = async () =>
    (await home.rows(plugin, "SELECT count(*) FROM items WHERE label='hang-interrupted'"))[0]![0];
  const before = Number(await interrupted());
  const index = home.reports.length;
  const response = await home.request(
    "/hang",
    { method: "POST" },
    { ...init, deadline: Date.now() + 300 },
  );
  await response.text();
  expect(await interrupted()).toBe(before + 1);
  expect(home.reports.slice(index)).toMatchObject([{ plugin, source: "call" }]);
});

it("runs more statements in one call than a Worker may make subrequests", async () => {
  const reads = await host.json<{ count: number; ms: number }>("/many?n=10500&mode=read", {
    method: "POST",
    user: "u1",
  });
  expect(reads.count).toBe(0);
  const writes = await host.json<{ count: number; ms: number }>("/many?n=500&mode=write", {
    method: "POST",
    user: "u1",
  });
  expect(writes.count).toBe(500);
  const inTransaction = await host.json<{ count: number; ms: number }>("/many?n=2000&mode=txn", {
    method: "POST",
    user: "u1",
  });
  expect(inTransaction.count).toBe(2_500);
});

it("streams a response that uses the database after its headers went out, and reports after", async () => {
  const before = home.reports.length;
  const resume = Promise.withResolvers<void>();
  const reporting = Promise.withResolvers<void>();
  const accept = Promise.withResolvers<void>();
  home.beforeCallback = async (path) => {
    if (path === "/capabilities/pages/changed") await resume.promise;
    if (path === "/report") {
      reporting.resolve();
      await accept.promise;
    }
  };
  try {
    const response = await home.request("/stream", {}, init);
    expect(response.status).toBe(200);
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let text = decoder.decode((await reader.read()).value);
    expect(home.reports).toHaveLength(before);
    resume.resolve();
    while (!text.endsWith("chunk 3 sees 3\n")) {
      const item = await reader.read();
      expect(item.done).toBe(false);
      text += decoder.decode(item.value);
    }
    expect(text).toBe("chunk 1 sees 1\nchunk 2 sees 2\nchunk 3 sees 3\n");
    await reporting.promise;
    expect(home.reports).toHaveLength(before);
    accept.resolve();
    expect((await reader.read()).done).toBe(true);
    expect(home.reports.slice(before)).toMatchObject([
      { source: "call", report: { pagesChanged: true } },
    ]);
  } finally {
    resume.resolve();
    accept.resolve();
    delete home.beforeCallback;
  }
});
it("runs a workflow across a durable sleep from the Home's clock", async () => {
  const index = home.reports.length;
  const hints = home.calls.length;
  await host.json("/nap", {
    method: "POST",
    user: "u1",
    body: JSON.stringify({ id: "nap-1", ms: 1_500 }),
  });
  await completed("nap-1");
  const steps = await host.json<Array<{ step: string; at: number }>>(`/steps/nap-1`, {
    user: "u1",
  });
  expect(steps.map((s) => s.step)).toEqual(["before", "after"]);
  expect(steps[1]!.at - steps[0]!.at).toBeGreaterThanOrEqual(1_400);
  const reports = home.reports.slice(index);
  // Starting the workflow asked for a wake at once; its sleep then came due on the clock.
  expect(home.calls.slice(hints).some((c) => c.path === "/work-queued")).toBe(true);
  expect(reports.filter((r) => r.source === "wake").length).toBeGreaterThanOrEqual(2);
  expect(latest()?.report.nextWakeAt).toBeNull();
});

it("lets a workflow wait suspended with nothing due, and resumes it from a request", async () => {
  await host.json("/held", {
    method: "POST",
    user: "u1",
    body: JSON.stringify({ id: "held-1" }),
  });
  await vi.waitFor(
    () => expect(latest()?.report.batch?.runs?.some((run) => run.status === "waiting")).toBe(true),
    { timeout: 4000 },
  );
  const held = await host.json<Array<{ step: string }>>(`/steps/held-1`, { user: "u1" });
  expect(held).toHaveLength(1);
  const token = held[0]!.step.replace(/^token:/u, "");
  const started = Date.now();
  await home.wake(plugin);
  expect(latest()?.report.nextWakeAt).toBeNull();
  expect(Date.now() - started).toBeLessThan(5000);
  await host.json("/answer", {
    method: "POST",
    user: "u1",
    body: JSON.stringify({ token, value: "yes" }),
  });
  await completed("held-1");
  const steps = await host.json<Array<{ step: string }>>(`/steps/held-1`, { user: "u1" });
  expect(steps.map((s) => s.step)).toEqual([`token:${token}`, "answered:yes"]);
});

it("limits the Home's query to a single read and rolls back writes", async () => {
  const sql = "SELECT count(*) FROM items WHERE label = 'blob'";
  const query = (sql: string) =>
    home.control("/__host/query", { sql, maxRows: 100, maxBytes: 10000, maxCellChars: 100 }, init);
  expect(await query(sql)).toMatchObject({ ok: true, value: { rows: [[1]] } });
  for (const write of ["DELETE FROM items", "SELECT 1; DELETE FROM items"])
    expect(await query(write)).toMatchObject({ ok: false, error: { reason: "QueryRefused" } });
  expect(await query(sql)).toMatchObject({ ok: true, value: { rows: [[1]] } });
});
