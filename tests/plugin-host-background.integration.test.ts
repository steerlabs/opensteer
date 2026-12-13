import {
  hostBackgroundCommand,
  hostBackgroundDetail,
  hostScheduleRuns,
  hostWorkflowRuns,
} from "../apps/host/src/plugins/host/host-resources.js";
import { createId } from "../packages/core/src/index.js";
import { PluginStore } from "../packages/database/src/index.js";
import type { RunnerIdentity } from "../packages/orchestration/src/index.js";
import { PluginStopCoordinator } from "../apps/host/src/plugins/plugin-stop-coordinator.js";
import { hasUnfinishedPluginWorkflows } from "../apps/host/src/plugins/engine-storage.js";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { afterAll, afterEach, beforeAll, expect, test, vi } from "vitest";
import type { CallbackInput } from "../packages/plugin-host/src/protocol.js";
import { hostFixture } from "./plugin-host.test-support.js";

let f: Awaited<ReturnType<typeof hostFixture>>;
let plugin: string;
type Message = CallbackInput<"/report">;
const fixture = (path: string) =>
  readFile(
    new URL("../packages/plugin-host/test/fixtures/stateless/" + path, import.meta.url),
    "utf8",
  );

beforeAll(async () => {
  const source = await fixture("index.ts");
  f = await hostFixture({
    keepForMs: 0,
    files: {
      "index.ts": source.replace(
        "export const app = Layer.mergeAll(",
        `
      import {Cron} from "effect";
      import {ClusterCron} from "effect/cluster";
      const log = (name) => Effect.flatMap(Effect.service(SqlClient.SqlClient),
        sql => sql.unsafe("INSERT INTO steps (run, step, at) VALUES (?, 'tick', ?)", [name,Date.now()])).pipe(Effect.orDie);
      const tick = ClusterCron.make({ name:"tick",cron:Cron.parseUnsafe("*/3 * * * * *","UTC"), execute:log("tick") });
      const manual = ClusterCron.make({ name:"manual",cron:Cron.parseUnsafe("0 0 0 1 1 *","UTC"), execute:log("manual") });
      const fail = ClusterCron.make({ name:"fail",cron:Cron.parseUnsafe("0 0 0 1 1 *","UTC"), execute:Effect.andThen(log("failure"),Effect.die("job failed")) });
      export const app = Layer.mergeAll(tick,manual,fail,`,
      ),
      "migrations/0001_init.sql": await fixture("migrations/0001_init.sql"),
    },
  });
  plugin = await f.publish("clock");
}, 120_000);
afterAll(async () => {
  await f?.close();
});
afterEach(() => expect(f.errors.splice(0)).toEqual([]));

function report(matches: (message: Message) => boolean, id = plugin) {
  const result = Promise.withResolvers<Message>();
  const check = (event: Message) => {
    if (event.plugin === id && matches(event)) {
      f.events.off("report", check);
      result.resolve(event);
    }
  };
  f.events.on("report", check);
  return result.promise;
}
const tick = (name = "tick") =>
  report(
    (event) =>
      !!event.report.batch?.runs?.some(
        (r) => r.run.kind === "scheduled" && r.run.job === name && r.status === "completed",
      ),
  );
async function steps(name: string, id = plugin) {
  const response = await f.home.client.query(id, {
    sql: "SELECT step FROM steps WHERE run=? ORDER BY id",
    params: [name],
    maxRows: 100,
    maxCellChars: 100,
    maxBytes: 10000,
  });
  if (!response.ok) throw new Error(response.error.message);
  return response.value.rows.map((row) => row[0]);
}
async function startNap(ms: number) {
  const id = randomUUID();
  const issued = f.home.grants.issue({
    ownerId: f.owner,
    slots: [],
    purpose: "call",
    plugin,
    build: f.build,
    links: [],
    caller: f.owner,
  });
  try {
    const res = await f.home.client.serve(
      plugin,
      {
        caller: f.owner,
        build: f.build,
        context: {
          invocation: issued.invocation.id,
          via: "request",
          reference: null,
          kind: "request",
          name: "nap",
        },
      },
      {
        path: "/nap",
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id, ms }),
      },
    );
    const executionId = await res.json();
    expect(res.status).toBe(200);
    return { id, executionId };
  } finally {
    issued.release();
  }
}

test("runs a schedule without traffic and recovers the mirrored wake after Home restart", async () => {
  await tick();
  expect((await steps("tick")).length).toBeGreaterThan(0);
  const first = await f.storage.runs(plugin, { kind: "scheduled", limit: 1 });
  expect(first.items[0]).toMatchObject({ name: "tick", status: "completed" });
  await f.restart();
  const next = await tick();
  // The next slot can come due while the Home persists this report.
  const completed = next.report.batch?.runs?.findLast(
    (r) => r.run.kind === "scheduled" && r.run.job === "tick" && r.status === "completed",
  );
  expect(completed).toBeDefined();
  expect(next.report.nextWakeAt).toBeGreaterThan(completed!.time);
  expect(next.report.nextWakeAt! % 3_000).toBe(0);
  expect((await f.storage.runs(plugin, { kind: "scheduled", limit: 1 })).items[0]?.runKey).not.toBe(
    first.items[0]?.runKey,
  );
}, 30_000);

test("a sleeping workflow resumes from its own state when Home restarts an idle worker", async () => {
  const sleeping = report((e) => !!e.report.batch?.runs?.some((r) => r.status === "sleeping"));
  const { id } = await startNap(3500);
  await sleeping;
  expect(await steps(id)).toEqual(["before"]);
  const generation = f.home.process.state().generation;
  const done = report(
    (e) =>
      !!e.report.batch?.runs?.some((r) => r.run.kind === "workflow" && r.status === "completed"),
  );
  // Stop the clock, which ends the wake it may be sending, so the host has nothing in flight; the
  // clock started again wakes the plugin, which starts the host.
  expect(await f.home.background.agentWork(true)).toBe(true);
  expect(await f.home.process.stopIfIdle()).toBe(true);
  await f.home.background.agentWork(false);
  await done;
  expect(f.home.process.state().generation).toBeGreaterThan(generation);
  expect(await steps(id)).toEqual(["before", "after"]);
}, 30_000);

test("lists current jobs and runs a job now or reruns a slot through the command door", async () => {
  const caller = await f.run("full-access");
  const page = (await f.call(caller, "plugin_resources", {
    pluginId: plugin,
    resource: "schedules",
  })) as { schedules: { id: string; name: string }[]; runs: { id: string; name: string }[] };
  const job = page.schedules.find((s) => s.name === "manual")!;
  expect(job).toMatchObject({
    enabled: true,
    nextAt: expect.any(String),
    timing: { kind: "cron" },
  });
  const change = { action: "schedule.run", schedule: "manual", scheduleId: job.id } as const;
  const reader = await f.connect(plugin);
  await expect(
    f.call(reader, "opensteer_plugin_resource_update", { pluginId: plugin, change }),
  ).rejects.toThrow();
  expect(await steps("manual")).toEqual([]);
  const manual = tick("manual");
  expect(
    await f.call(caller, "opensteer_plugin_resource_update", { pluginId: plugin, change }),
  ).toMatchObject({ status: "done" });
  const message = await manual;
  const slot = message.report.batch!.runs!.find(
    (r) => r.run.kind === "scheduled" && r.run.job === "manual",
  )!.run;
  expect(slot.kind).toBe("scheduled");
  const run = (await f.storage.runs(plugin, { kind: "scheduled", limit: 20 })).items.find(
    (r) => slot.kind === "scheduled" && r.runKey === slot.slot,
  )!;
  const repeated = tick("manual");
  expect(
    await hostBackgroundCommand(f.home.tools, f.owner, {
      type: "plugins.schedule.run",
      pluginId: plugin,
      schedule: "manual",
      scheduleId: run.id,
      idempotencyKey: randomUUID(),
    }),
  ).toEqual({ type: "plugins.schedule.run" });
  await repeated;
  expect(await steps("manual")).toEqual(["tick", "tick"]);
  const owner = await hostScheduleRuns(f.home.tools, f.owner, { pluginId: plugin });
  expect(owner?.runs.map((r) => r.id)).toContain(run.id);
  expect(
    await hostScheduleRuns(f.home.tools, f.owner, { pluginId: plugin, pending: true }),
  ).toEqual({ runs: [], pending: [], cursor: null });
}, 30_000);

test("an authorized caller cancels and reruns a sleeping workflow", async () => {
  const caller = await f.run("full-access");
  const sleeping = report((e) => !!e.report.batch?.runs?.some((r) => r.status === "sleeping"));
  const { id, executionId } = await startNap(60_000);
  await sleeping;
  const run = (await f.storage.runs(plugin, { kind: "workflow", limit: 10 })).items.find(
    (r) => r.runKey === executionId,
  )!;
  expect(run).toMatchObject({ name: "Nap", status: "sleeping" });
  const change = { action: "workflow.stop", runId: run.id } as const;
  await expect(
    f.call(await f.connect(plugin), "opensteer_plugin_resource_update", {
      pluginId: plugin,
      change,
    }),
  ).rejects.toThrow();
  const cancelled = report(
    (e) =>
      !!e.report.batch?.runs?.some(
        (r) =>
          r.run.kind === "workflow" &&
          r.run.executionId === executionId &&
          r.status === "cancelled",
      ),
  );
  expect(
    await f.call(caller, "opensteer_plugin_resource_update", { pluginId: plugin, change }),
  ).toMatchObject({ status: "done" });
  await cancelled;
  expect(
    await hostWorkflowRuns(f.home.tools, f.owner, {
      pluginId: plugin,
      workflow: "Nap",
      runIds: [run.id],
    }),
  ).toMatchObject({ runs: [{ id: run.id, status: "terminated" }] });
  const again = report(
    (e) =>
      !!e.report.batch?.runs?.some(
        (r) =>
          r.run.kind === "workflow" && r.run.executionId === executionId && r.status === "sleeping",
      ),
  );
  const rerun = { action: "schedule.run", schedule: "Nap", scheduleId: run.id } as const;
  await expect(
    f.call(await f.connect(plugin), "opensteer_plugin_resource_update", {
      pluginId: plugin,
      change: rerun,
    }),
  ).rejects.toThrow();
  expect(
    await f.call(caller, "opensteer_plugin_resource_update", { pluginId: plugin, change: rerun }),
  ).toMatchObject({ status: "done" });
  await again;
  expect(await steps(id)).toEqual(["before", "before"]);
}, 30_000);

test("Stop drains a wake the Home's clock sent before reporting that work is stopped", async () => {
  const admitted = Promise.withResolvers<string>();
  f.events.once("admitted", admitted.resolve);
  expect(await admitted.promise).toBe(plugin);
  expect(f.home.background.busy()).toBe(true);
  f.setStopped(true);
  try {
    expect(await f.home.background.agentWork(true)).toBe(true);
    expect(f.home.background.busy()).toBe(false);
    expect(f.home.background.nextWakeAt()).toBeNull();
  } finally {
    f.setStopped(false);
    await f.home.background.agentWork(false);
  }
}, 30_000);

test("a wake whose report is lost ends with the Home's own request, and the clock wakes the plugin again", async () => {
  const lost = new Error("The Home lost the wake's report");
  const report = f.home.background.report;
  let woken = 0;
  let droppedAfter: number | undefined;
  const admitted = (id: string) => void (id === plugin && woken++);
  f.events.on("admitted", admitted);
  f.home.background.report = async (call, signal) => {
    if (
      call.input.plugin === plugin &&
      call.input.source === "wake" &&
      droppedAfter === undefined
    ) {
      droppedAfter = woken;
      throw lost;
    }
    return report(call, signal);
  };
  try {
    await tick();
  } finally {
    f.home.background.report = report;
    f.events.off("admitted", admitted);
  }
  // The tick that reached the Home came from a later wake the Home sent itself.
  expect(droppedAfter).toBeGreaterThan(0);
  expect(woken).toBeGreaterThan(droppedAfter!);
  expect(f.errors.splice(0)).toContain(lost);
}, 30_000);

test("unsupported agent-started workflows, approvals and webhooks are empty", async () => {
  const caller = await f.run("full-access");
  expect(
    await f.call(caller, "plugin_resources", { pluginId: plugin, resource: "webhooks" }),
  ).toEqual([]);
  for (const change of [
    { action: "workflow.start", workflow: "Nap", input: {}, key: randomUUID() },
    { action: "webhook.remove", webhookId: "absent" },
    { action: "schedule.configure", schedule: "tick", enabled: false },
  ] as const) {
    expect(
      await f.call(caller, "opensteer_plugin_resource_update", { pluginId: plugin, change }),
    ).toEqual({ items: [], changed: false });
  }
});

test("Stop is provable while idle without launching the host, and blocks a wake even after a foreground start", async () => {
  f.setStopped(true);
  await f.restart();
  const coordinator = new PluginStopCoordinator({
    background: () => f.home.background,
    pluginService: () => f.home.service,
    pluginExecutions: () => f.executions,
    hasUnfinishedWorkflows: () => hasUnfinishedPluginWorkflows(f.database),
    isCurrent: () => true,
    log: { warn: (details) => f.errors.push(details) },
  });
  const runnerId = createId("runner");
  const mode = new Date().toISOString();
  const register = async (agentsStoppedSince: string | null) => {
    coordinator.onHostingRunnerRegistered({ runnerId, agentsStoppedSince } as RunnerIdentity);
    await coordinator.settled();
  };
  try {
    await register(mode);
    expect(coordinator.proofFor(runnerId, true)).toBe(mode);
    expect(f.home.process.state()).toEqual({ status: "idle", generation: 0 });
    expect(f.home.background.nextWakeAt()).toBeNull();
    const before = await steps("tick");
    expect(await f.home.background.wake(plugin, f.owner)).toBe(false);
    expect(await steps("tick")).toEqual(before);
    expect(f.home.background.busy()).toBe(false);
    f.setStopped(false);
    const resumed = tick();
    await register(null);
    expect(coordinator.proofFor(runnerId, true)).toBeUndefined();
    await resumed;
  } finally {
    coordinator.close();
    f.setStopped(false);
  }
}, 30_000);

test("the Home wakes no Off or removed plugin while another plugin runs", async () => {
  // Its first wake runs with the clock stopped, so no wake the clock sends runs beside it.
  await f.home.background.agentWork(true);
  const id = await f.publish("clockoff");
  try {
    expect(await f.home.background.wake(id, f.owner)).toBe(true);
  } finally {
    await f.home.background.agentWork(false);
  }
  await f.home.records.setAccess(f.owner, id, "off");
  await f.home.background.changed(id);
  const off = await steps("tick", id);
  expect(
    (await f.storage.due(new Date(Date.now() + 60_000))).map((row) => row.pluginId),
  ).not.toContain(id);
  expect(await f.home.background.wake(id, f.owner)).toBe(false);
  await tick();
  expect(await steps("tick", id)).toEqual(off);
  await f.home.records.setAccess(f.owner, id, "all");
  const resumed = report((e) => !!e.report.batch?.runs?.some((r) => r.status === "completed"), id);
  await f.home.background.changed(id);
  await resumed;
  await new PluginStore(f.database).markDeleting(f.owner, id);
  await f.home.background.changed(id);
  const removed = await steps("tick", id);
  expect(
    (await f.storage.due(new Date(Date.now() + 60_000))).map((row) => row.pluginId),
  ).not.toContain(id);
  expect(await f.home.background.wake(id, f.owner)).toBe(false);
  await tick();
  expect(await steps("tick", id)).toEqual(removed);
  await f.home.client.remove(id);
}, 30_000);

test("a wake whose plugin or access changes before its grant is refused, not reported as an error", async () => {
  const id = await f.publish("clockmoved");
  const stale = await f.home.tools.plugins(f.owner);
  await f.publish("clockmoved", id);
  const plugins = vi.spyOn(f.home.tools, "plugins").mockResolvedValueOnce(stale);
  expect(await f.home.background.wake(id, f.owner)).toBe(false);
  plugins.mockRestore();
  // Access ends after the wake's first check, before its grant asks again.
  const { authority } = f.home.tools.options;
  const authorize = authority.authorize.bind(authority);
  let checked = false;
  vi.spyOn(authority, "authorize").mockImplementation(async (request, ...rest) => {
    if (request.plugin !== id || checked) return authorize(request, ...rest);
    checked = true;
    const answer = await authorize(request, ...rest);
    await f.home.records.setAccess(f.owner, id, "off");
    return answer;
  });
  expect(await f.home.background.wake(id, f.owner)).toBe(false);
}, 30_000);

test("pages run history by stable job and slot identities and sweeps only ended history", async () => {
  const caller = await f.run("full-access");
  const old = new Date(Date.now() - 32 * 86_400_000);
  const updates = Array.from({ length: 55 }, (_, i) => ({
    kind: "workflow" as const,
    name: "sync",
    runKey: "key" + i,
    status: "completed" as const,
    time: old,
  }));
  await f.storage.recordRuns(plugin, [
    ...updates,
    { kind: "workflow", name: "waiting", runKey: "long", status: "waiting", time: old },
  ]);
  await f.storage.recordRuns(
    plugin,
    updates.map((update, i) => ({
      ...update,
      kind: "scheduled" as const,
      name: "archive" + i,
      runKey: old.toISOString(),
    })),
  );
  const schedules = await hostScheduleRuns(f.home.tools, f.owner, { pluginId: plugin });
  expect(schedules?.runs).toHaveLength(50);
  const rest = await hostScheduleRuns(f.home.tools, f.owner, {
    pluginId: plugin,
    cursor: schedules!.cursor!,
  });
  const archived = [...schedules!.runs, ...rest!.runs].filter((r) =>
    r.schedule.startsWith("archive"),
  );
  expect(new Set(archived.map((r) => r.id)).size).toBe(55);
  const input = { pluginId: plugin, workflow: "sync" };
  const first = await hostWorkflowRuns(f.home.tools, f.owner, input);
  expect(first?.runs).toHaveLength(50);
  const second = await hostWorkflowRuns(f.home.tools, f.owner, {
    ...input,
    cursor: first!.cursor!,
  });
  expect(second?.runs).toHaveLength(5);
  expect(second?.cursor).toBeNull();
  expect(new Set([...first!.runs, ...second!.runs].map((r) => r.id)).size).toBe(55);
  const list = (await f.call(caller, "plugin_resources", {
    pluginId: plugin,
    resource: "workflows",
  })) as { next: string; items: unknown[] };
  expect(list.items).toHaveLength(10);
  const more = await f.call(caller, "plugin_resources", {
    pluginId: plugin,
    resource: "workflows",
    cursor: list.next,
  });
  expect(more).not.toHaveProperty("definitions");
  await expect(
    f.call(caller, "plugin_resources", {
      pluginId: plugin,
      resource: "schedules",
      cursor: list.next,
    }),
  ).rejects.toMatchObject({ reason: "plugin-cursor-stale" });
  await f.executions.startWorkspacePayloadRetention(30, f.owner);
  expect((await hostWorkflowRuns(f.home.tools, f.owner, input))?.runs).toHaveLength(0);
  expect(
    (await hostWorkflowRuns(f.home.tools, f.owner, { ...input, workflow: "waiting" }))?.runs,
  ).toHaveLength(1);
}, 30_000);

test("redelivery is idempotent and a stale build cannot overwrite failure or history", async () => {
  const id = await f.publish("clockfail");
  await f.home.records.setAccess(f.owner, id, "off");
  await f.home.background.changed(id);
  const state = {
    nextWakeAt: new Date(3000),
    failure: { reason: "start-failed" as const, message: "Cannot start", at: 42, settings: [] },
    parked: [{ kind: "workflow" as const, name: "Held", runs: 1 }],
  };
  const update = {
    kind: "workflow" as const,
    name: "Held",
    runKey: "queued",
    status: "parked" as const,
    time: new Date(1200),
  };
  await f.storage.acceptReport(id, f.build, state, [update]);
  const first = await f.storage.state(id);
  await f.storage.acceptReport(id, f.build, state, [update]);
  expect(await f.storage.state(id)).toEqual(first);
  expect((await hostBackgroundDetail(f.home.tools, f.owner, id))?.backgroundUnavailable).toBe(
    "Cannot start",
  );
  expect(
    await f.storage.acceptReport(
      id,
      "0".repeat(64),
      { failure: null, parked: [], nextWakeAt: null },
      [{ ...update, runKey: "other" }],
    ),
  ).toBeUndefined();
  expect((await f.storage.runs(id, { kind: "workflow", limit: 10 })).items).toHaveLength(1);
  expect(await f.storage.state(id)).toEqual(first);
  await f.storage.acceptReport(id, f.build, { ...state, failure: null }, []);
  expect((await hostBackgroundDetail(f.home.tools, f.owner, id))?.backgroundUnavailable).toMatch(
    /Held/,
  );
}, 30_000);

test("shows a failing job while the framework backs off", async () => {
  const detail = await hostBackgroundDetail(f.home.tools, f.owner, plugin);
  const failed = report(
    (e) =>
      !!e.report.batch?.runs?.some(
        (r) => r.run.kind === "scheduled" && r.run.job === "fail" && r.status === "retrying",
      ),
  );
  await hostBackgroundCommand(f.home.tools, f.owner, {
    type: "plugins.schedule.run",
    pluginId: plugin,
    schedule: "fail",
    scheduleId: detail!.schedules.find((s) => s.name === "fail")!.settings.id,
    idempotencyKey: randomUUID(),
  });
  const first = await failed;
  expect(first.report.nextWakeAt).not.toBeNull();
  expect(
    (await hostBackgroundDetail(f.home.tools, f.owner, plugin))?.backgroundUnavailable,
  ).toMatch(/fail.*retrying/i);
  expect(
    (await hostScheduleRuns(f.home.tools, f.owner, { pluginId: plugin }))?.runs.find(
      (r) => r.schedule === "fail",
    ),
  ).toMatchObject({ failure: expect.stringMatching(/retrying/i), status: "failed" });
  await tick();
  const failures = await steps("failure");
  expect(failures.length).toBeGreaterThan(0);
  expect(failures.length).toBeLessThan(5);
  // A failing runner has a 25s wake budget and a 20s shutdown budget. Allow
  // for both the failure report and the following scheduled wake.
}, 100_000);
