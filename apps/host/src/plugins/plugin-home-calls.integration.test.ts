import { randomUUID } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import { execFileSync } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { hiddenTargetMessage, AgentConnectionIdSchema, type AgentGrant } from "@opensteer/core";
import { AgentConnectionStore } from "@opensteer/database";
import { cloneTestDatabase } from "@opensteer/database/test-support/database";
import { hostApiVersion, interfaceEpoch } from "@opensteer/deployment-authority";
import type { HostToRunnerMessage } from "@opensteer/protocol";
import { sql } from "kysely";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import { connectAgent } from "../runtime/connected-agent.test-support.js";
import { traceQueries } from "../runtime/trace-queries.test-support.js";
import {
  connectCallerMachine,
  rejectRunsExcept,
  startPrivateMachineHost,
} from "../runtime/private-machine-host.test-support.js";
import { testRpcData } from "../server/test-host-api-request.js";
import {
  createInProcessHomeFilesTransport,
  testNativeFsHelperBinary,
} from "../threads/home-files.test-support.js";
import type { HomeFilesTransport } from "../threads/rooted-file-reader.js";
import { RunFileRelay } from "../agents/run-file-relay.js";
import { publishSandbox } from "./plugin-publish.test-support.js";
import { PluginAuthority } from "./plugin-authority.js";
import { PluginExecutions } from "./plugin-executions.js";

interface PluginFixture {
  pluginFixtureFiles(revision: number): { readonly path: string; readonly content: string }[];
  pluginFixtureRegistry(
    waiting?: () => void,
    catalogFiles?: readonly { readonly path: string; readonly content: string }[],
    handle?: (request: IncomingMessage, response: ServerResponse) => boolean,
  ): Promise<{ readonly origin: string; readonly address: string; close(): Promise<void> }>;
}
const pluginFixture = () =>
  import(
    fileURLToPath(new URL("../../../../scripts/plugin-engine/fixture.ts", import.meta.url))
  ) as Promise<PluginFixture>;

// These need a PostgreSQL test database, which `pnpm test:integration` provides.
const integration = process.env.OPENSTEER_TEST_DATABASE_URL ? describe : describe.skip;

/**
 * The plugin's code reaches the Home only through `ctx.opensteer`. Each tool answers with what
 * the call gave it, so a refusal is read exactly as the plugin read it.
 */
const pluginSource = `
import { defineApp, object, string, number, mutation, query, router, userInterval, workflow } from "apps";
const answer = async (call) => {
  try {
    return JSON.stringify({ value: await call() });
  } catch (error) {
    return JSON.stringify({ failed: { tag: error._tag, code: error.code, message: error.message,
      status: error.status, operationId: error.operationId, receipt: error.receipt } });
  }
};
const callHome = (ctx, { name, args, key }) =>
  answer(() => ctx.opensteer.home.tools.call(name, JSON.parse(args), key ? { idempotencyKey: key } : undefined));
const home = mutation({ input: object({ name: string(), args: string(), key: string() }) }, callHome);
const tools = query({ input: object({}) }, (ctx) =>
  answer(async () => (await ctx.opensteer.home.tools.list()).map((tool) => tool.name)));
const signal = mutation({ input: object({ count: number() }) }, async (ctx, { count }) => {
  for (let index = 0; index < count; index++) await ctx.opensteer.changed();
  return count;
});
const count = query({ input: object({}) }, async () => 7);
// A phone layout's sidebar: the standard one, as a tree.
const sidebar = query({ input: object({}) }, async () => ({
  tree: [{ type: "Tabs" }, { type: "NeedsYou" }, { type: "Tasks" }, { type: "Done" }],
}));
const own = mutation({ input: object({}) }, (ctx) => answer(() => ctx.opensteer.tools.call("count", {})));
const homeRead = query({ input: object({ name: string(), args: string(), key: string() }) }, callHome);
// Waits until the Home stops answering this invocation, or its own connection is gone, then
// tries one more call.
const linger = mutation({ input: object({ until: string(), args: string() }) }, async (ctx, { until, args }) => {
  for (let index = 0; index < 300; index++) {
    try {
      const listed = await ctx.opensteer.home.tools.list();
      if (until === "empty" && listed.length === 0) break;
    } catch {
      if (until === "refused") break;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return callHome(ctx, { name: "opensteer_task_create", args, key: "" });
});
// Calls one of this plugin's own tools through its connection's plugin_call, as an agent would.
const callOwn = async (ctx, tool, input, key) => {
  const found = await ctx.opensteer.home.tools.call("discover", { query: "Caller" });
  const item = found.structuredContent.items.find((entry) => entry.name === "Caller");
  return ctx.opensteer.home.tools.call(
    "plugin_call",
    { calls: { path: item.id + "." + tool, input } },
    key ? { idempotencyKey: key } : undefined,
  );
};
// A write to a plugin through the connection: what a Supervised connection asks about.
const asking = mutation({ input: object({ key: string() }) }, (ctx, { key }) =>
  answer(() => callOwn(ctx, "signal", { count: 0 }, key)));
// Runs long enough for the engine to be stopped under it.
const nap = mutation({ input: object({}) }, async () => {
  await new Promise((resolve) => setTimeout(resolve, 120000));
  return "woke";
});
const slow = mutation({ input: object({ key: string() }) }, (ctx, { key }) =>
  answer(() => callOwn(ctx, "nap", {}, key)));
// This plugin's own read and write tools under the invocation's own authority.
const ownRead = query({ input: object({}) }, (ctx) => answer(() => ctx.opensteer.tools.call("count", {})));
const parallelReads = mutation({ input: object({ count: number() }) }, async (ctx, { count }) => {
  const results = await Promise.allSettled(
    Array.from({ length: count }, () => ctx.opensteer.home.tools.call("opensteer_task_list", {})));
  const refused = results.flatMap((result) => result.status === "rejected"
    ? [result.reason.code + ": " + result.reason.message]
    : result.value.isError ? [JSON.stringify(result.value.structuredContent)] : []);
  return JSON.stringify({ succeeded: results.length - refused.length, refused });
});
const recurse = query({ input: object({ remaining: number(), path: string() }) }, async (ctx, { remaining, path }) => {
  if (remaining === 0) return JSON.stringify({ finished: true });
  try {
    const input = { remaining: remaining - 1, path };
    return path && remaining % 2 === 1
      ? (await ctx.opensteer.home.tools.call("plugin_call", { calls: { path, input } })).structuredContent.result.execution.value.value
      : (await ctx.opensteer.tools.call("recurse", input)).value;
  } catch (error) {
    return JSON.stringify({ code: error.code, message: error.message });
  }
});
const broken = query({ input: object({}) }, async () => "x".repeat(60_000));
const ownFailure = query({ input: object({}) }, (ctx) => answer(() => ctx.opensteer.tools.call("broken", {})));
const ownWrite = query({ input: object({}) }, (ctx) =>
  answer(() => ctx.opensteer.tools.call("signal", { count: 0 })));
const nestedWrite = query({ input: object({}) }, (ctx) =>
  answer(() => ctx.opensteer.tools.call("ownWrite", {})));
const ownWriteFromWrite = mutation({ input: object({}) }, (ctx) =>
  answer(() => ctx.opensteer.tools.call("signal", { count: 0 })));
const flow = workflow({ input: object({ title: string() }) }, async (ctx, { title }) =>
  ctx.step.runMutation("create", home, {
    name: "opensteer_task_create",
    args: JSON.stringify({ mode: "async", message: "From a step", title }),
    key: "",
  }));
// The fixture asks the first attempt to fail after its Home call. The retry makes the same call
// again, then one more.
const stepFlow = workflow({ input: object({ title: string() }) }, async (ctx, { title }) => {
  return ctx.step.do("create", { retries: { limit: 2, delay: "3 seconds" } }, async (step) => {
    const create = (name) =>
      step.opensteer.home.tools.call("opensteer_task_create", {
        mode: "async",
        message: "From step.do",
        title: name,
      });
    await create(title);
    const attempt = await step.fetch("https://api.fixture.invalid/workflow-step-attempt", { method: "POST" });
    if (await attempt.text() === "retry") throw new Error("The first attempt fails after its call");
    await create(title + " retried");
    return "done";
  });
});
const ownFlow = workflow({ input: object({ title: string() }) }, async (ctx) =>
  ctx.step.do("read", { retries: { limit: 0, delay: "1 second" } }, async (step) => {
    const result = await step.opensteer.tools.call("nestedWrite", {});
    const nested = JSON.parse(result.value).value;
    const refusal = JSON.parse(nested.value);
    if (result.status !== "completed" || nested.status !== "completed" ||
        refusal.failed?.code !== "not_found" || refusal.failed.message !== ${JSON.stringify(hiddenTargetMessage)} ||
        ["status", "receipt", "operationId"].some(key => key in refusal || key in refusal.failed)) {
      throw new Error("Expected the workflow's nested query to refuse the mutation");
    }
    return "refused";
  }));
const start = mutation({ input: object({ title: string(), workflow: string() }) }, async (ctx, { title, workflow }) =>
  (await ctx.workflows.start({ workflow: workflow || "flow", input: { title }, key: title })).id);
const cascade = workflow({ input: object({ title: string() }) }, async (ctx, { title }) =>
  ctx.step.runMutation("start", start, { title: title + " child", workflow: "ownFlow" }));
export default defineApp({}, {
  tools: router({ home, homeRead, tools, signal, count, sidebar, own, linger, start, asking, nap, slow, ownRead, ownFailure, broken, ownWrite, nestedWrite, ownWriteFromWrite, parallelReads, recurse }),
  workflows: { flow, stepFlow, ownFlow, cascade },
  schedules: {
    asked: userInterval({ hours: 1 }, asking, { key: "scheduled-ask" }),
    nested: userInterval({ hours: 1 }, ownWriteFromWrite, {}),
    limited: userInterval({ hours: 1 }, ownWriteFromWrite, {}),
  },
});`;

integration("a plugin's code calling the Home through ctx.opensteer", () => {
  const close: (() => Promise<unknown>)[] = [];
  let host: Awaited<ReturnType<typeof startPrivateMachineHost>>;
  let pluginId: string;
  let stepAttempts = 0;
  let sidebarReads = 0;
  const runnerCommands: { readonly at: string; readonly threadId: string }[] = [];
  let runnerClose:
    { readonly at: string; readonly code: number; readonly reason: string } | undefined;
  beforeAll(async () => {
    const database = await cloneTestDatabase("host");
    close.unshift(async () => database.drop?.());
    const { pluginFixtureFiles, pluginFixtureRegistry } = await pluginFixture();
    const registry = await pluginFixtureRegistry(
      undefined,
      pluginFixtureFiles(1),
      (request, response) => {
        if (request.url === "/sidebar-read") {
          sidebarReads += 1;
          response.end("read");
          return true;
        }
        if (request.method !== "POST" || request.url !== "/workflow-step-attempt") return false;
        stepAttempts += 1;
        response.end(stepAttempts === 1 ? "retry" : "continue");
        return true;
      },
    );
    close.unshift(() => registry.close());
    const relay = new RunFileRelay();
    let homeFiles: HomeFilesTransport;
    host = await startPrivateMachineHost(database.url, {
      logger: false,
      homeFilesTransport: {
        relay,
        requestHomeFile: (...args) => homeFiles.requestHomeFile(...args),
      },
      pluginCatalog: { url: `${registry.origin}/catalog` },
      pluginEngine: {
        npmRegistry: registry.origin,
        selfOrigin: { origin: "https://api.fixture.invalid", address: registry.address },
      },
    });
    close.unshift(() => host.close());
    homeFiles = createInProcessHomeFilesTransport({
      relay,
      runnerId: host.agentHome.computerId,
      agentHomePath: host.agentHome.path,
      helperBinary: testNativeFsHelperBinary,
    }).transport;
    const machine = await connectCallerMachine(host, {
      name: "Home computer",
      token: host.hostingRunnerEnrollmentToken,
    });
    rejectRunsExcept(machine.primary, () => false);
    machine.primary.socket.on("message", (raw) => {
      const frame = JSON.parse(raw.toString()) as HostToRunnerMessage;
      if (frame.type === "host.command" && frame.command.type === "run.execute") {
        runnerCommands.push({
          at: new Date().toISOString(),
          threadId: frame.command.context.threadId,
        });
      }
    });
    machine.primary.socket.once("close", (code, reason) => {
      runnerClose = { at: new Date().toISOString(), code, reason: reason.toString() };
    });
    close.unshift(() => machine.close());
    // Published as the person would: the sandbox source is a folder in Agent home.
    ({ pluginId } = await publishSandbox(host, {
      name: "Caller",
      folder: "caller-plugin",
      files: [
        ...pluginFixtureFiles(1).filter((file) => file.path !== "index.ts"),
        { path: "index.ts", content: pluginSource },
      ],
    }));
  }, 300_000);
  afterAll(async () => {
    for (const step of close) await step().catch(() => undefined);
  }, 120_000);

  const owner = () => ({ headers: host.ownerHeaders });
  const connect = (
    connection: {
      grant: AgentGrant;
      accessMode: "approval-required" | "auto" | "full-access";
    } | null,
  ) =>
    testRpcData(
      host.origin,
      "commands.dispatch",
      { type: "plugins.connection.set", pluginId, idempotencyKey: randomUUID(), connection },
      owner(),
    );
  /** What the plugin's own tool returned, parsed from the text it answered with. */
  const run = async (tool: string, input: Record<string, string | number>) => {
    const reply = await testRpcData(
      host.origin,
      "plugins.call",
      { pluginId, version: 1, tool, input, idempotencyKey: randomUUID() },
      owner(),
    );
    return answered(reply.result);
  };
  const createTask = (title: string, key = "") =>
    run("home", {
      name: "opensteer_task_create",
      args: JSON.stringify({ mode: "async", message: "Start this", title }),
      key,
    });
  const tasksTitled = (title: string) =>
    host.store.database
      .selectFrom("threads")
      .select(["id", "createdAt"])
      .where("title", "=", title)
      .execute();
  const pluginConnection = async () =>
    new AgentConnectionStore(host.store.database).pluginBinding(host.ownerId, pluginId, 1);
  const pending = () =>
    host.store.database
      .selectFrom("requests")
      .select("id")
      .where("status", "=", "pending")
      .execute();

  it("answers twelve Home reads sent in parallel from sandbox code", async () => {
    await connect({ grant: { scope: "everything" }, accessMode: "full-access" });
    expect(await run("parallelReads", { count: 12 })).toEqual({ succeeded: 12, refused: [] });
  });

  const nestedTooDeeply = {
    code: "resource_exhausted",
    message: "This plugin's tool calls are nested too deeply.",
  };

  it("refuses deeply nested own-tool calls and lets the plugin continue", async () => {
    expect(await run("recurse", { remaining: 2, path: "" })).toEqual({ finished: true });
    expect(await run("recurse", { remaining: 24, path: "" })).toEqual(nestedTooDeeply);
    expect(await run("count", {})).toBe(7);
  });

  it("refuses own-tool calls nested deeply through the plugin's connection, and lets it continue", async () => {
    await connect({ grant: { scope: "everything" }, accessMode: "full-access" });
    const found = (await run("home", {
      name: "discover",
      args: JSON.stringify({ query: "Caller" }),
      key: "",
    })) as {
      value: { structuredContent: { items: { id: string; name: string }[] } };
    };
    const path = `${found.value.structuredContent.items.find(({ name }) => name === "Caller")!.id}.recurse`;
    expect(await run("recurse", { remaining: 2, path })).toEqual({ finished: true });
    expect(await run("recurse", { remaining: 24, path })).toEqual(nestedTooDeeply);
    expect(await run("count", {})).toBe(7);
  });

  it("creates a task as the plugin's own connection, recording its receipt in the same transaction", async () => {
    await connect({
      grant: { scope: "selected", tasks: true, resources: [] },
      accessMode: "full-access",
    });
    const binding = await pluginConnection();
    expect(binding).toBeDefined();
    const db = host.store.database;
    // Which transaction makes each task: its row changes again as soon as its first turn starts.
    await sql`create table task_births (id text primary key, xid text not null)`.execute(db);
    await sql`create function note_task_birth() returns trigger language plpgsql as $$ begin
      insert into task_births values (new.id, pg_current_xact_id()::xid::text); return new; end $$`.execute(
      db,
    );
    await sql`create trigger note_task_birth after insert on threads
      for each row execute function note_task_birth()`.execute(db);
    const created = await createTask("Plugin task");
    expect(created, JSON.stringify(created)).toHaveProperty("value");
    const [task, ...more] = await tasksTitled("Plugin task");
    expect(more).toEqual([]);
    // The task stands in the plugin connection's lineage.
    expect(
      await host.store.database
        .selectFrom("threads")
        .select("originConnectionId")
        .where("id", "=", task!.id)
        .executeTakeFirstOrThrow(),
    ).toEqual({ originConnectionId: binding!.id });
    // Its receipt is one transaction with it, so there is never one without the other: a call that
    // was cut off left both, and is answered from the receipt, or left neither. Compared by the
    // transaction and not by time, since the task's is the Home's clock and the receipt's is not.
    const { rows } = await sql<{ receipt: string; status: string; task: string }>`
      select c.xmin::text as receipt, c.status, b.xid as task
      from commands c join task_births b on b.id = c.thread_id
      where c.type = 'thread.start' and c.thread_id = ${task!.id}`.execute(db);
    expect(rows).toEqual([{ receipt: rows[0]?.task, status: "succeeded", task: rows[0]?.task }]);
    await sql`drop trigger note_task_birth on threads; drop function note_task_birth; drop table task_births`.execute(
      db,
    );
    // This fixture never runs the harness. The Runner must answer its dispatch so it stays
    // connected for later Home calls, even when the suite runs past the acknowledgement deadline.
    await vi.waitFor(
      async () => {
        const run = await host.store.database
          .selectFrom("runs")
          .select("status")
          .where("threadId", "=", task!.id)
          .executeTakeFirstOrThrow();
        expect(run, JSON.stringify({ runnerCommands, runnerClose })).toEqual({ status: "failed" });
      },
      { timeout: 20_000 },
    );
  });

  it("answers one keyed call once across invocations", async () => {
    const key = `same-${randomUUID()}`;
    const first = (await createTask("Keyed task", key)) as Created;
    const second = (await createTask("Keyed task", key)) as Created;
    expect(first, JSON.stringify(first)).toHaveProperty("value");
    expect(second, JSON.stringify(second)).toHaveProperty("value");
    // The receipt is the same task and Run; its status is read again when answered.
    expect(second.value.structuredContent).toMatchObject({
      taskId: first.value.structuredContent.taskId,
      runId: first.value.structuredContent.runId,
    });
    expect(await tasksTitled("Keyed task")).toHaveLength(1);
  });

  it("calls the plugin's own tool under the owner's call", async () => {
    expect(JSON.stringify(await run("own", {}))).toContain("7");
  });

  it("offers reads only through the plugin's grant", async () => {
    const [task] = await tasksTitled("Plugin task");
    const read = () =>
      run("home", {
        name: "opensteer_task_read",
        args: JSON.stringify({ taskId: task!.id }),
        key: "",
      });
    expect(JSON.stringify(await read())).toContain("Plugin task");
    await connect({
      grant: { scope: "selected", tasks: false, resources: [] },
      accessMode: "auto",
    });
    const listed = (await run("tools", {})) as { value: string[] };
    expect(listed.value).not.toContain("opensteer_task_read");
    expect(listed.value).not.toContain("opensteer_task_create");
    expect(await read()).toEqual({
      failed: {
        tag: "OpensteerCallFailed",
        code: "not_found",
        message: hiddenTargetMessage,
      },
    });
  });

  it(
    "ends a Supervised schedule's asking call with its Request, and runs it once by key when allowed",
    { timeout: 90_000 },
    async () => {
      await connect({
        grant: {
          scope: "selected",
          tasks: false,
          resources: [
            { kind: "plugin", target: { kind: "installed", pluginId }, access: "read-write" },
          ],
        },
        accessMode: "approval-required",
      });
      const binding = (await pluginConnection())!;
      const written = async () =>
        (
          await host.store.database
            .selectFrom("pluginExecutions")
            .select("id")
            .where("connectionId", "=", binding.id)
            .where("state", "=", "completed")
            .execute()
        ).length;
      await testRpcData(
        host.origin,
        "commands.dispatch",
        {
          type: "plugins.schedule.configure",
          pluginId,
          schedule: "asked",
          enabled: true,
          idempotencyKey: randomUUID(),
        },
        owner(),
      );
      const due = await sql`update plugin_engine.plugin_engine_schedules
      set next_at = (now() at time zone 'UTC') - interval '1 second'
      where app = ${pluginId} and name = 'asked'`.execute(host.store.database);
      expect(due.numAffectedRows).toBe(1n);
      await vi
        .waitFor(async () => expect(await pending()).not.toEqual([]), { timeout: 30_000 })
        .catch(async (error: unknown) => {
          const runs = await sql`select * from plugin_engine.plugin_engine_scheduled_runs
          where app = ${pluginId} and name = 'asked'`.execute(host.store.database);
          const executions = await host.store.database
            .selectFrom("pluginExecutions")
            .select(["id", "state", "reason", "admittedAccessMode"])
            .where("scheduledRunId", "is not", null)
            .execute();
          throw new Error(
            `${String(error)} runs=${JSON.stringify(runs.rows)} executions=${JSON.stringify(executions)}`,
          );
        });
      const [request, ...more] = await pending();
      expect(more).toEqual([]);
      // The scheduled invocation was not held for the person: it ended while the Request is
      // still open.
      const scheduled = await vi.waitFor(
        async () => {
          const { rows } = await sql<{ status: string; finished_at: Date | null }>`
            select status, finished_at from plugin_engine.plugin_engine_scheduled_runs
            where app = ${pluginId} and name = 'asked'`.execute(host.store.database);
          expect(rows).toHaveLength(1);
          expect(rows[0]!.status).not.toBe("running");
          return rows[0]!;
        },
        { timeout: 15_000 },
      );
      expect(scheduled.status).toBe("succeeded");
      expect(await pending()).toEqual([request]);
      // The same key from another invocation answers at once with the open Request.
      const asked = (await run("asking", { key: "scheduled-ask" })) as {
        value?: { structuredContent?: Record<string, unknown> };
      };
      expect(asked.value?.structuredContent, JSON.stringify(asked)).toMatchObject({
        status: "pending",
        requestId: request!.id,
      });
      expect(await pending()).toEqual([request]);
      expect(await written()).toBe(0);
      await testRpcData(
        host.origin,
        "commands.dispatch",
        {
          type: "request.respond",
          idempotencyKey: randomUUID(),
          requestId: request!.id,
          expectedRevision: (await host.store.requests.revision(request!.id))!,
          response: { kind: "form", answers: { decision: ["allow"] } },
        },
        owner(),
      );
      expect(await pending()).toEqual([]);
      // A later invocation with the same key reads the outcome: the allowed call runs then, once.
      type Answer = { value?: { structuredContent?: Record<string, unknown> } };
      const outcome = (await run("asking", { key: "scheduled-ask" })) as Answer;
      expect(outcome.value?.structuredContent, JSON.stringify(outcome)).toMatchObject({
        status: "completed",
      });
      expect(await written()).toBe(1);
      // The same receipt again (a stored record, so its keys may come back in another order).
      const again = (await run("asking", { key: "scheduled-ask" })) as Answer;
      expect(again.value?.structuredContent).toEqual(outcome.value?.structuredContent);
      expect(await written()).toBe(1);
      await testRpcData(
        host.origin,
        "commands.dispatch",
        {
          type: "plugins.schedule.configure",
          pluginId,
          schedule: "asked",
          enabled: false,
          idempotencyKey: randomUUID(),
        },
        owner(),
      );
    },
  );

  it(
    "names a workflow step's call by the step, creating one task",
    { timeout: 90_000 },
    async () => {
      await connect({
        grant: { scope: "selected", tasks: true, resources: [] },
        accessMode: "full-access",
      });
      await runRaw("start", { title: "Step task", workflow: "" });
      await vi
        .waitFor(async () => expect(await tasksTitled("Step task")).toHaveLength(1), {
          timeout: 30_000,
        })
        .catch(async (error: unknown) => {
          const runs = await sql`select * from plugin_engine.plugin_engine_workflow_runs
          where app = ${pluginId}`.execute(host.store.database);
          throw new Error(`${String(error)} runs=${JSON.stringify(runs.rows)}`);
        });
      const [task] = await tasksTitled("Step task");
      const receipts = await host.store.database
        .selectFrom("commands")
        .select("id")
        .where("type", "=", "thread.start")
        .where("threadId", "=", task!.id)
        .execute();
      expect(receipts).toHaveLength(1);
    },
  );

  it("refuses a Home call with no connection exactly as an unknown tool, while changed() still notifies", async () => {
    await connect(null);
    const socket = await ownerSocket();
    close.unshift(async () => socket.close());
    const notices = collect(socket, pluginId);
    const known = await createTask("No connection");
    const unknown = await run("home", { name: "no_such_tool", args: "{}", key: "" });
    expect(JSON.stringify(known)).toBe(JSON.stringify(unknown));
    expect(known).toEqual({
      failed: {
        tag: "OpensteerCallFailed",
        code: "not_found",
        message: hiddenTargetMessage,
      },
    });
    expect(await run("tools", {})).toEqual({ value: [] });
    expect(await tasksTitled("No connection")).toEqual([]);
    // A burst of change notices reaches the owner coalesced, at most one per 250 ms window, as
    // data only (no plugin or category names, so no client re-reads its plugins).
    const started = Date.now();
    expect(returned(await runRaw("signal", { count: 100 }))).toBe(100);
    await vi.waitFor(() => expect(notices.data.some(({ at }) => at >= started)).toBe(true), {
      timeout: 5_000,
    });
    const burst = notices.data.filter(({ at }) => at >= started);
    expect(burst.length).toBeLessThanOrEqual(Math.ceil((Date.now() - started) / 250) + 1);
    for (const { message } of burst)
      expect(message).toEqual({ type: "host.plugins-changed", dataPluginIds: [pluginId] });
  });

  it("ends what a plugin does with its own connection when the plugin is disconnected, not the invocation", async () => {
    await connect({
      grant: { scope: "selected", tasks: true, resources: [] },
      accessMode: "full-access",
    });
    const lingering = run("linger", {
      until: "empty",
      args: JSON.stringify({
        mode: "async",
        message: "Too late",
        title: "After plugin disconnect",
      }),
    });
    await vi.waitFor(
      async () =>
        await host.store.database
          .selectFrom("pluginExecutions")
          .select("id")
          .where("ownerCallDigest", "is not", null)
          .where("state", "=", "running")
          .executeTakeFirstOrThrow(),
      { timeout: 15_000 },
    );
    await connect(null);
    expect(await lingering).toEqual({
      failed: {
        tag: "OpensteerCallFailed",
        code: "not_found",
        message: hiddenTargetMessage,
      },
    });
    expect(await tasksTitled("After plugin disconnect")).toEqual([]);
  });

  it("puts the stock interface back on web and the phone when the plugin that activated it is disconnected", async () => {
    // Builds the person published, kept but not active.
    const stored = async (platform: "web" | "mobile") => {
      const buildId = `uib_${randomUUID()}`;
      await host.store.database
        .insertInto("uiBuilds")
        .values({
          buildId,
          platform,
          createdAt: new Date(),
          hostApiVersion,
          epoch: interfaceEpoch,
          sourceRevision: null,
          files: sql`${JSON.stringify(
            platform === "web"
              ? [
                  {
                    path: "index.html",
                    sha256: "a".repeat(64),
                    sizeBytes: 1,
                    contentType: "text/html; charset=utf-8",
                  },
                ]
              : [],
          )}::jsonb` as never,
          sizeBytes: 1,
          author: sql`${JSON.stringify({ kind: "person" })}::jsonb` as never,
          layout:
            platform === "mobile"
              ? (sql`${JSON.stringify({
                  version: 2,
                  sidebar: { plugin: "app_x", tool: "sidebar" },
                })}::jsonb` as never)
              : null,
        })
        .execute();
      return buildId;
    };
    const web = await stored("web");
    const mobile = await stored("mobile");
    const active = () =>
      host.store.database
        .selectFrom("uiBuilds")
        .select(["buildId", "activatorConnectionId"])
        .where("active", "=", true)
        .orderBy("buildId")
        .execute();
    // Even a full-access plugin cannot activate a build. Exercise disconnect on pre-review selections too.
    await connect({ grant: { scope: "everything" }, accessMode: "full-access" });
    const binding = await pluginConnection();
    for (const [platform, buildId] of [
      ["web", web],
      ["mobile", mobile],
    ] as const)
      expect(
        await run("home", {
          name: "opensteer_command",
          args: JSON.stringify({ command: { type: "ui.activate", platform, buildId } }),
          key: "",
        }),
      ).not.toMatchObject({ value: { structuredContent: { status: "done" } } });
    expect(await active()).toEqual([]);
    await host.store.database
      .updateTable("uiBuilds")
      .set({ active: true, activatorConnectionId: binding!.id })
      .where("buildId", "in", [web, mobile])
      .execute();
    expect(await active()).toEqual(
      [web, mobile].toSorted().map((buildId) => ({ buildId, activatorConnectionId: binding!.id })),
    );
    // The person disconnects the plugin: its connection ends, and so does the interface it chose.
    await connect(null);
    expect(await active()).toEqual([]);
    expect(
      await host.store.database
        .selectFrom("uiBuilds")
        .select(["buildId", "activatorConnectionId", "revoked", "previous"])
        .where("buildId", "in", [web, mobile])
        .orderBy("buildId")
        .execute(),
    ).toEqual(
      [web, mobile].toSorted().map((buildId) => ({
        buildId,
        activatorConnectionId: binding!.id,
        revoked: true,
        previous: false,
      })),
    );
    const ui = (await testRpcData(host.origin, "ui.get", {} as never, owner())) as {
      platforms: Record<"web" | "mobile", { active: unknown; builds: { buildId: string }[] }>;
    };
    expect(ui.platforms.web.active).toBeNull();
    expect(ui.platforms.mobile.active).toBeNull();
    expect(ui.platforms.web.builds.map((build) => build.buildId)).toContain(web);
    expect(ui.platforms.mobile.builds.map((build) => build.buildId)).toContain(mobile);
  });

  /**
   * A second plugin, apart from this file's own, with the whole Home at Full access, and a mobile
   * build of the person's, kept but not active, that the plugin can make the phone's interface.
   */
  const choosingPlugin = async (name: string) => {
    const files = [
      ...(await pluginFixture()).pluginFixtureFiles(1).filter((file) => file.path !== "index.ts"),
      { path: "index.ts", content: pluginSource },
    ];
    const folder = `${name.toLowerCase()}-plugin`;
    const { pluginId } = await publishSandbox(host, { name, folder, files });
    const dispatch = (command: Record<string, unknown>) =>
      testRpcData(
        host.origin,
        "commands.dispatch",
        { ...command, idempotencyKey: randomUUID() } as never,
        owner(),
      ) as Promise<Record<string, unknown>>;
    const layout = `${folder}-phone`;
    await mkdir(join(host.agentHome.path, layout), { recursive: true });
    await writeFile(
      join(host.agentHome.path, layout, "layout.json"),
      JSON.stringify({ version: 2, sidebar: { plugin: pluginId, tool: "sidebar" } }),
    );
    const published = await dispatch({
      type: "ui.publish",
      platform: "mobile",
      path: layout,
      activate: false,
    });
    const { buildId } = published.build as { buildId: string };
    await dispatch({
      type: "plugins.connection.set",
      pluginId,
      connection: { grant: { scope: "everything" }, accessMode: "full-access" },
    });
    return {
      pluginId,
      buildId,
      dispatch,
      /** The plugin's next version, published by the person from its folder as it now stands. */
      republish: (extra: Record<string, unknown> = {}) =>
        dispatch({
          type: "plugins.publish",
          name,
          pluginId,
          parts: { sandbox: { path: folder } },
          ...extra,
        }),
      /** Seed an existing, pre-review choice so handoff and revocation remain covered. */
      activate: async (version: number) => {
        const binding = await new AgentConnectionStore(host.store.database).pluginBinding(
          host.ownerId,
          pluginId,
          version,
        );
        await dispatch({
          type: "ui.activate",
          platform: "mobile",
          buildId,
          expectedActiveBuildId: null,
        });
        await host.store.database
          .updateTable("uiBuilds")
          .set({ activatorConnectionId: binding!.id })
          .where("buildId", "=", buildId)
          .execute();
      },
      binding: async (version: number) =>
        (
          await new AgentConnectionStore(host.store.database).pluginBinding(
            host.ownerId,
            pluginId,
            version,
          )
        )?.id,
      /** The active build and who made it active, as the Home holds it. */
      active: () =>
        host.store.database
          .selectFrom("uiBuilds")
          .select(["buildId", "activatorConnectionId"])
          .where("active", "=", true)
          .execute(),
      /** What the phone draws: the build of the active layout, or null for the standard one. */
      phoneBuild: async () => {
        const { mobile } = (await testRpcData(host.origin, "ui.get", {} as never, owner()))
          .platforms;
        return mobile.layout ? (mobile.active?.buildId ?? null) : null;
      },
    };
  };

  it("keeps the phone's interface across a new plugin version and puts the stock one back when the plugin is disconnected", async () => {
    const chooser = await choosingPlugin("Chooser");
    expect(await chooser.phoneBuild()).toBeNull();
    await chooser.activate(1);
    const first = await chooser.binding(1);
    expect(await chooser.active()).toEqual([
      { buildId: chooser.buildId, activatorConnectionId: first },
    ]);
    expect(await chooser.phoneBuild()).toBe(chooser.buildId);
    // A new version hands the plugin's connection over: not a Disconnect. The build stays, and
    // the plugin's new connection is behind it.
    await writeFile(
      join(host.agentHome.path, "chooser-plugin", "index.ts"),
      `${pluginSource}\n// A second version.\n`,
    );
    expect(await chooser.republish()).toMatchObject({ version: 2 });
    const successor = await chooser.binding(2);
    expect(successor).toBeDefined();
    expect(successor).not.toBe(first);
    expect(await chooser.active()).toEqual([
      { buildId: chooser.buildId, activatorConnectionId: successor },
    ]);
    expect(await chooser.phoneBuild()).toBe(chooser.buildId);
    // The person disconnects the plugin: its connection ends with no successor.
    await chooser.dispatch({
      type: "plugins.connection.set",
      pluginId: chooser.pluginId,
      connection: null,
    });
    expect(await chooser.active()).toEqual([]);
    // The phone is told what the Home now holds.
    expect(await chooser.phoneBuild()).toBeNull();
  });

  it("tells the phone the stock interface once a new version ends the plugin's connection in the engine's transaction", async () => {
    const ender = await choosingPlugin("Ender");
    await ender.activate(1);
    expect(await ender.phoneBuild()).toBe(ender.buildId);
    // A version published with no connection ends the plugin's own, with no successor, inside
    // the engine's transaction, whose commit notices reach the Host once it commits.
    await writeFile(
      join(host.agentHome.path, "ender-plugin", "index.ts"),
      `${pluginSource}\n// A second version.\n`,
    );
    expect(await ender.republish({ connection: null })).toMatchObject({ version: 2 });
    expect(await ender.binding(2)).toBeUndefined();
    expect(await ender.active()).toEqual([]);
    expect(await ender.phoneBuild()).toBeNull();
  });

  it("tells open clients to reread the Home's settings once a new version ends the plugin's connection in the engine's transaction", async () => {
    const teller = await choosingPlugin("Teller");
    // What an open client is told: the revision of the Home's settings, which it rereads on a move.
    const settingsRevision = async () =>
      (await testRpcData(host.origin, "resources.detail.get", { kind: "settings" }, owner()))
        .revision;
    const stock = await settingsRevision();
    await teller.activate(1);
    // An activation tells open clients.
    const activated = await settingsRevision();
    expect(activated).not.toBe(stock);
    await writeFile(
      join(host.agentHome.path, "teller-plugin", "index.ts"),
      `${pluginSource}\n// A second version.\n`,
    );
    expect(await teller.republish({ connection: null })).toMatchObject({ version: 2 });
    // The stock interface is back, so open clients are told as after an activation.
    expect(await teller.active()).toEqual([]);
    expect(await settingsRevision()).not.toBe(activated);
  });

  it("puts the stock interface back as soon as the plugin behind it is removed", async () => {
    const leaver = await choosingPlugin("Leaver");
    await leaver.activate(1);
    expect(await leaver.phoneBuild()).toBe(leaver.buildId);
    // A removed plugin's connection has ended by what it is. Its Disconnect, which puts the
    // stock interface back, is driven when the removal commits: nothing else wakes the
    // connection worker for it.
    await leaver.dispatch({ type: "plugins.remove", pluginId: leaver.pluginId });
    await vi.waitFor(async () => expect(await leaver.active()).toEqual([]), {
      timeout: 30_000,
      interval: 100,
    });
    expect(await leaver.phoneBuild()).toBeNull();
  });

  it("ends the invocation when the agent that called it is disconnected", async () => {
    await connect({
      grant: { scope: "selected", tasks: true, resources: [] },
      accessMode: "full-access",
    });
    const agent = await connectAgent(host, { scope: "everything" });
    close.unshift(() => agent.close());
    const root = (await agent.call("discover", { query: "Caller" })).structuredContent as {
      items: { id: string; name: string }[];
    };
    const item = root.items.find(({ name }) => name === "Caller");
    const call = agent
      .call("plugin_call", {
        calls: {
          path: `${item!.id}.linger`,
          input: {
            until: "refused",
            args: JSON.stringify({ mode: "async", message: "Too late", title: "After invoker" }),
          },
        },
        operationKey: `invoker-${randomUUID()}`,
      })
      .catch((error: unknown) => error);
    const execution = await vi.waitFor(
      async () =>
        await host.store.database
          .selectFrom("pluginExecutions")
          .select(["id", "state"])
          .where("connectionId", "=", agent.id)
          .where("state", "=", "running")
          .executeTakeFirstOrThrow(),
      { timeout: 15_000 },
    );
    await testRpcData(
      host.origin,
      "commands.dispatch",
      { type: "connection.revoke", connectionId: agent.id, idempotencyKey: randomUUID() },
      owner(),
    );
    await vi.waitFor(
      async () =>
        expect(
          (
            await host.store.database
              .selectFrom("pluginExecutions")
              .select("state")
              .where("id", "=", execution.id)
              .executeTakeFirstOrThrow()
          ).state,
        ).not.toBe("running"),
      { timeout: 30_000 },
    );
    await call;
    expect(await tasksTitled("After invoker")).toEqual([]);
  });

  /** What the plugin's tool answered a new agent connected with this access to the plugin. */
  const callAs = async (access: "read" | "read-write", tool: string) => {
    const agent = await connectAgent(host, {
      scope: "selected",
      tasks: false,
      resources: [{ kind: "plugin", target: { kind: "installed", pluginId }, access }],
    });
    try {
      const root = (await agent.call("discover", { query: "Caller" })).structuredContent as {
        items: { id: string; name: string }[];
      };
      const item = root.items.find(({ name }) => name === "Caller");
      const reply = await agent.call("plugin_call", {
        calls: { path: `${item!.id}.${tool}`, input: {} },
        operationKey: `effect-${randomUUID()}`,
      });
      return JSON.stringify(reply.structuredContent);
    } finally {
      await agent.close();
    }
  };

  it("lets a read grant reach the plugin's own read tool from sandbox code, and says why one failed", async () => {
    const statements: string[] = [];
    const tracing = new AsyncLocalStorage<boolean>();
    const readExecutions = new Set<string>();
    const trace = traceQueries((sql) => {
      if (tracing.getStore()) statements.push(sql);
    });
    const pin = PluginAuthority.prototype.pinOwnerCall;
    const pinMeter = vi
      .spyOn(PluginAuthority.prototype, "pinOwnerCall")
      .mockImplementation(function (this: PluginAuthority, ...args) {
        if (tracing.getStore()) readExecutions.add(args[0]);
        return pin.apply(this, args);
      });
    const authorize = PluginAuthority.prototype.authorize;
    const authMeter = vi.spyOn(PluginAuthority.prototype, "authorize").mockImplementation(function (
      this: PluginAuthority,
      ...args
    ) {
      return args[0].execution && readExecutions.has(args[0].execution)
        ? tracing.run(true, () => authorize.apply(this, args))
        : authorize.apply(this, args);
    });
    const original = PluginExecutions.prototype.callOwner;
    const meter = vi.spyOn(PluginExecutions.prototype, "callOwner").mockImplementation(function (
      this: PluginExecutions,
      ...args
    ) {
      return args[1].tool === "count"
        ? tracing.run(true, () => original.apply(this, args))
        : original.apply(this, args);
    });
    const read = await callAs("read", "ownRead").finally(() => {
      meter.mockRestore();
      pinMeter.mockRestore();
      authMeter.mockRestore();
      trace.mockRestore();
    });
    console.info("Host statements inside one inherited read", statements.length);
    expect.soft(statements.length).toBeGreaterThan(0);
    expect
      .soft(statements.filter((sql) => /^(insert into|update) "plugin_executions"/i.test(sql)))
      .toEqual([]);
    expect(read).toContain("7");
    expect(read).not.toContain("failed");
    const ownerFailure = await run("ownFailure", {});
    // A read that did not complete answers failed, with its reason, as a write would.
    expect.soft(ownerFailure).toMatchObject({
      value: { status: "failed", reason: expect.any(String) },
    });
    const inherited = JSON.parse(await callAs("read", "ownFailure")) as { result: unknown };
    expect.soft(answered(inherited.result)).toEqual(ownerFailure);
  });

  it("admits an agent's own-tool call from sandbox code by the called tool's effect", async () => {
    // A read grant reaches the plugin's read tool and not its write tool, which reads as absent.
    const refusal = {
      failed: { tag: "OpensteerCallFailed", code: "not_found", message: hiddenTargetMessage },
    };
    const readAs = async (access: "read" | "read-write", tool: string) => {
      const reply = JSON.parse(await callAs(access, tool)) as { result: unknown };
      return answered(reply.result);
    };
    for (const access of ["read", "read-write"] as const) {
      expect(await readAs(access, "ownWrite")).toEqual(refusal);
      const nested = (await readAs(access, "nestedWrite")) as {
        value: { status: string; value: string };
      };
      expect(nested.value.status).toBe("completed");
      expect(JSON.parse(nested.value.value)).toEqual(refusal);
    }
    expect(await callAs("read-write", "ownWriteFromWrite")).not.toContain("failed");
  });

  it("keeps an agent's authority on own-tool calls from its schedules and workflow steps", async () => {
    const agent = await connectAgent(host, {
      scope: "selected",
      tasks: false,
      resources: [
        { kind: "plugin", target: { kind: "installed", pluginId }, access: "read-write" },
      ],
    });
    try {
      const db = host.store.database;
      const configured = await agent.call("opensteer_command", {
        command: {
          type: "plugins.schedule.configure",
          pluginId,
          schedule: "nested",
          enabled: true,
          idempotencyKey: randomUUID(),
        },
      });
      expect(configured.structuredContent).toMatchObject({ status: "done" });
      await sql`update plugin_engine.plugin_engine_schedules set next_at = (now() at time zone 'UTC') - interval '1 second'
        where app = ${pluginId} and name = 'nested'`.execute(db);
      const firing = await vi.waitFor(
        async () => {
          const row = await db
            .selectFrom("pluginExecutions")
            .select(["caller", "mode"])
            .where("connectionId", "=", agent.id)
            .where("scheduledRunId", "is not", null)
            .where("state", "=", "completed")
            .executeTakeFirstOrThrow();
          return row;
        },
        { timeout: 15_000 },
      );
      expect.soft(firing.caller).not.toBe("personal");
      expect
        .soft(
          await db
            .selectFrom("pluginExecutions")
            .select(["caller", "mode", "connectionId"])
            .where("ownerCallVersion", "is not", null)
            .where("connectionId", "=", agent.id)
            .execute(),
        )
        .toContainEqual({ ...firing, connectionId: agent.id });

      const found = await agent.call("discover", { query: "Caller" });
      const { items } = found.structuredContent as { items: { id: string; name: string }[] };
      const item = items.find(({ name }) => name === "Caller")!;
      const title = randomUUID();
      const started = await agent.call("plugin_call", {
        calls: { path: `${item.id}.start`, input: { title, workflow: "cascade" } },
        operationKey: randomUUID(),
      });
      expect(started.structuredContent).toMatchObject({ status: "completed" });
      const child = await vi.waitFor(
        async () => {
          const listed = await testRpcData(
            host.origin,
            "plugins.workflow.runs",
            { pluginId, workflow: "ownFlow" },
            owner(),
          );
          expect(listed.runs).toHaveLength(1);
          return listed.runs[0]!;
        },
        { timeout: 15_000 },
      );
      expect(
        await db
          .selectFrom("pluginWorkflowAuthority")
          .select("starterConnectionId")
          .where("runId", "=", child.id)
          .executeTakeFirst(),
      ).toEqual({ starterConnectionId: agent.id });
      const run = await vi.waitFor(
        async () => {
          const listed = await testRpcData(
            host.origin,
            "plugins.workflow.runs",
            { pluginId, workflow: "ownFlow" },
            owner(),
          );
          const result = listed.runs.find(
            ({ status }) => status === "complete" || status === "errored",
          );
          expect(result).toBeDefined();
          return result!;
        },
        { timeout: 15_000 },
      );
      expect(run).toMatchObject({ status: "complete", failure: null });
    } finally {
      await agent.close();
    }
  });

  it(
    "holds the person's schedule to the plugin's tools, and not their own call",
    { timeout: 90_000 },
    async () => {
      const db = host.store.database;
      /** Each write of the plugin's own tools, by its code or the person. */
      const ownWrites = async () =>
        (
          await db
            .selectFrom("pluginExecutions")
            .select("id")
            .where("ownerCallVersion", "is not", null)
            .where("connectionId", "is", null)
            .where("state", "=", "completed")
            .execute()
        ).length;
      const dispatch = (input: Record<string, unknown>) =>
        testRpcData(
          host.origin,
          "commands.dispatch",
          { pluginId, idempotencyKey: randomUUID(), ...input } as never,
          owner(),
        );
      await dispatch({ type: "plugins.schedule.configure", schedule: "limited", enabled: true });
      let fired = 0;
      const fire = async () => {
        const before = await ownWrites();
        await sql`update plugin_engine.plugin_engine_schedules
          set next_at = (now() at time zone 'UTC') - interval '1 second'
          where app = ${pluginId} and name = 'limited'`.execute(db);
        fired += 1;
        await vi.waitFor(
          async () => {
            const { rows } = await sql<{ status: string }>`
              select status from plugin_engine.plugin_engine_scheduled_runs
              where app = ${pluginId} and name = 'limited'`.execute(db);
            expect(rows).toEqual(Array.from({ length: fired }, () => ({ status: "succeeded" })));
          },
          { timeout: 30_000 },
        );
        return (await ownWrites()) - before;
      };
      // Every tool allowed: the schedule's code reaches the plugin's other write.
      expect(await fire()).toBe(1);

      await testRpcData(
        host.origin,
        "commands.dispatch",
        {
          type: "access.set",
          change: {
            kind: "plugin",
            pluginId,
            source: { kind: "plugin" },
            tools: { kind: "selected", names: ["count", "ownWriteFromWrite"] },
          },
          idempotencyKey: randomUUID(),
        },
        owner(),
      );
      try {
        expect(await fire()).toBe(0);

        // The person pressing the same button in the plugin's page is not limited.
        expect(await run("ownWriteFromWrite", {})).toMatchObject({
          value: { status: "completed", value: 0 },
        });
      } finally {
        await sql`update plugin_agent_settings set tools='{"kind":"all"}' where plugin_id=${pluginId}`.execute(
          db,
        );
        await dispatch({ type: "plugins.schedule.configure", schedule: "limited", enabled: false });
      }
    },
  );

  it("lets nothing under a call that only reads change anything, two calls down or through the Home", async () => {
    await connect({ grant: { scope: "everything" }, accessMode: "full-access" });
    /** What the plugin's tool answered a surface that reads by itself. */
    const surface = async (tool: string, input: Record<string, string> = {}) =>
      (
        await testRpcData(
          host.origin,
          "plugins.call",
          { pluginId, tool, input, idempotencyKey: randomUUID(), readOnly: true },
          owner(),
        )
      ).result;
    const refusal = { status: "refused", code: "not_read_only" };
    expect(await surface("signal")).toMatchObject(refusal);
    expect(answered(await surface("ownRead"))).toEqual({
      value: { status: "completed", value: 7 },
    });
    // A read that calls a write, and one more read in between.
    expect(answered(await surface("ownWrite"))).toMatchObject({ value: refusal });
    const nested = answered(await surface("nestedWrite")) as { value: { value: string } };
    expect(JSON.parse(nested.value.value)).toMatchObject({ value: refusal });

    // The plugin's own connection could start tasks, and call its write tool.
    const home = async (name: string, args: object) =>
      answered(await surface("homeRead", { name, args: JSON.stringify(args), key: "" }));
    const title = `Read ${randomUUID()}`;
    for (const [name, args] of [
      ["opensteer_task_create", { mode: "async", message: "No", title }],
      ["plugin_call", { calls: { path: "caller.signal", input: { count: 0 } } }],
    ] as const)
      expect(await home(name, args)).toMatchObject({ failed: { code: "access_denied" } });
    expect(await tasksTitled(title)).toEqual([]);
    // A task in no folder and with no icon, which the listing says nothing of.
    const plain = `Plain ${randomUUID()}`;
    await createTask(plain);
    const listed = await home("opensteer_task_list", {});
    expect(listed, JSON.stringify(listed)).toMatchObject({
      value: {
        structuredContent: {
          tasks: expect.arrayContaining([expect.objectContaining({ title: plain })]),
        },
      },
    });

    // The person's own call of the same tools does what they do.
    expect(await run("ownWrite", {})).toMatchObject({ value: { status: "completed", value: 0 } });
    const own = (await run("nestedWrite", {})) as { value: { value: string } };
    expect(JSON.parse(own.value.value)).toMatchObject({ value: { status: "completed" } });
    expect(
      await run("homeRead", { name: "opensteer_task_list", args: "{}", key: "" }),
    ).toHaveProperty("value");
  });

  it(
    "holds a sidebar an agent publishes to the plugin's tools and accounts",
    { timeout: 120_000 },
    async () => {
      const db = host.store.database;
      const { pluginFixtureFiles } = await pluginFixture();
      const linked = await publishSandbox(host, {
        name: "Linked",
        folder: "linked-plugin",
        files: [
          ...pluginFixtureFiles(1).filter((file) => file.path !== "index.ts"),
          {
            path: "index.ts",
            content: `
import { defineApp, defineProvider, object, query, router, secrets, string } from "apps";
const service = defineProvider({ name: "Linked", hosts: ["linked.example.com"], auth: { key: secrets({ label: "API key", fields: object({ token: string() }) }) } });
export default defineApp({ user: { accounts: { service } } }, { tools: router({
  sidebar: query({ input: object({}) }, async (ctx) => {
    await ctx.fetch("https://api.fixture.invalid/sidebar-read");
    return { tree: [{ type: "Text", children: ctx.user.accounts.service.fields.token ? "linked" : "no account" }] };
  }),
}) });`,
          },
        ],
      });
      const dispatch = (command: Record<string, unknown>) =>
        testRpcData(
          host.origin,
          "commands.dispatch",
          { idempotencyKey: randomUUID(), ...command } as never,
          owner(),
        );
      const slot = { pluginId: linked.pluginId, requirement: "service", scope: "user" } as const;
      const review = await testRpcData(host.origin, "plugins.account.review", slot, owner());
      await dispatch({
        type: "plugins.account.create",
        provider: review.requirement.provider,
        method: "key",
        fields: { token: "secret" },
        link: { ...slot, consent: review.consent },
      });
      const {
        rows: [account],
      } = await sql<{ account: string }>`select account from plugin_engine.opensteer_account_links
        where app = ${linked.pluginId}`.execute(db);
      await mkdir(join(host.agentHome.path, "ui/linked"), { recursive: true });
      await writeFile(
        join(host.agentHome.path, "ui/linked/layout.json"),
        JSON.stringify({ version: 2, sidebar: { plugin: linked.pluginId, tool: "sidebar" } }),
      );
      const agent = await connectAgent(host, { scope: "everything" });
      close.unshift(() => agent.close());
      /** What the agent reads, and whether the plugin's code ran for it. */
      const publishAsAgent = async () => {
        const before = sidebarReads;
        const reply = await agent.call("opensteer_command", {
          command: {
            type: "ui.publish",
            platform: "mobile",
            path: "ui/linked",
            activate: false,
            idempotencyKey: randomUUID(),
          },
        });
        return { ran: sidebarReads > before, answer: JSON.stringify(reply) };
      };
      const choose = (change: Record<string, unknown>) =>
        dispatch({
          type: "access.set",
          change: { kind: "plugin", pluginId: linked.pluginId, ...change },
        });
      const asPerson = async (readOnly?: true) =>
        (
          await testRpcData(
            host.origin,
            "plugins.call",
            {
              pluginId: linked.pluginId,
              tool: "sidebar",
              input: {},
              idempotencyKey: randomUUID(),
              ...(readOnly ? { readOnly } : {}),
            },
            owner(),
          )
        ).result;
      const drawn = {
        status: "completed",
        value: { tree: [{ type: "Text", children: "linked" }] },
      };

      const allowed = await publishAsAgent();
      expect(allowed.ran, allowed.answer).toBe(true);
      expect(allowed.answer).toContain("uib_");
      expect(await asPerson(true)).toEqual(drawn);

      await choose({ source: { kind: "plugin" }, tools: { kind: "selected", names: ["other"] } });
      const excluded = await publishAsAgent();
      expect(excluded.ran).toBe(false);
      expect(excluded.answer).toContain("isn’t one of the tools the person allows");
      // The phone's sidebar says the same, and the person's own page is not limited.
      expect(await asPerson(true)).toMatchObject({ status: "refused", code: "tool_off" });
      expect(await asPerson()).toEqual(drawn);
      await sql`update plugin_agent_settings set tools='{"kind":"all"}' where plugin_id=${linked.pluginId}`.execute(
        db,
      );

      for (const rule of ["ask", "refuse"]) {
        await choose({ source: { kind: "account", accountId: account!.account }, rule });
        const refused = await publishAsAgent();
        expect(refused.ran, `${rule}: ${refused.answer}`).toBe(false);
        expect(refused.answer).not.toContain("uib_");
        expect(await asPerson()).toEqual(drawn);
      }

      await choose({ source: { kind: "plugin" }, rule: "refuse" });
      const off = await publishAsAgent();
      expect(off.ran).toBe(false);
      expect(off.answer).toContain("isn’t set to Allow");
      expect(await asPerson(true)).toMatchObject({ status: "refused", code: "plugin_off" });
    },
  );

  it(
    "names a step.do body's calls by the step, so a retried attempt repeats them",
    { timeout: 90_000 },
    async () => {
      await connect({
        grant: { scope: "selected", tasks: true, resources: [] },
        accessMode: "full-access",
      });
      await runRaw("start", { title: "Do task", workflow: "stepFlow" });
      await vi
        .waitFor(async () => expect(await tasksTitled("Do task retried")).toHaveLength(1), {
          timeout: 60_000,
        })
        .catch(async (error: unknown) => {
          const runs = await sql`select * from plugin_engine.plugin_engine_workflow_runs
          where app = ${pluginId}`.execute(host.store.database);
          const first = await tasksTitled("Do task");
          const read = await testRpcData(
            host.origin,
            "plugins.workflow.runs",
            { pluginId, workflow: "stepFlow" },
            owner(),
          );
          throw new Error(
            `${String(error)} first=${first.length} runner=${JSON.stringify({ runnerCommands, runnerClose })} read=${JSON.stringify(read)} runs=${JSON.stringify(
              (runs.rows as Record<string, unknown>[]).map(({ encrypted: _, ...row }) => row),
            )}`,
          );
        });
      // The failed attempt's call and the retry's first call are one call: one task.
      expect(await tasksTitled("Do task")).toHaveLength(1);
      expect(stepAttempts).toBe(2);
    },
  );

  it(
    "reads what a stopped engine was doing as unknown, and a retry with the same key reads the same receipt",
    { timeout: 180_000 },
    async () => {
      await connect({
        grant: {
          scope: "selected",
          tasks: false,
          resources: [
            { kind: "plugin", target: { kind: "installed", pluginId }, access: "read-write" },
          ],
        },
        accessMode: "full-access",
      });
      const binding = (await pluginConnection())!;
      const database = host.store.database;
      const started = new Date();
      const key = `nap-${randomUUID()}`;
      const first = runRaw("slow", { key }).catch((error: unknown) => error);
      const napping = await vi.waitFor(
        async () => {
          const row = await database
            .selectFrom("pluginExecutions")
            .select(["id", "engineProcess"])
            .where("connectionId", "=", binding.id)
            .where("state", "=", "running")
            .where("engineUnsent", "is", null)
            .where("createdAt", ">=", started)
            .executeTakeFirstOrThrow();
          // The reservation commits before the service hands the call to the engine.
          expect(host.runtime.plugins.executionWasSent(row.id)).toBe(true);
          if (!row.engineProcess) throw new Error("The call has not reached the engine");
          return row;
        },
        { timeout: 30_000 },
      );
      const pid = napping.engineProcess!.pid;
      // Stops only this Host's own engine, a child of this test process, without its shutdown.
      expect(
        Number(
          execFileSync("ps", ["-o", "ppid=", "-p", String(pid)])
            .toString()
            .trim(),
        ),
      ).toBe(process.pid);
      process.kill(pid, "SIGUSR2");
      await first;
      // The owner's call and the call it made through the plugin's connection both read unknown.
      await vi.waitFor(
        async () => {
          const rows = await database
            .selectFrom("pluginExecutions")
            .select(["contactLostAt", "ownerCallDigest", "connectionId"])
            .where("createdAt", ">=", started)
            .execute();
          const outer = rows.filter((row) => row.ownerCallDigest !== null);
          const inner = rows.filter((row) => row.connectionId === binding.id);
          expect(outer).toHaveLength(1);
          expect(inner).toHaveLength(1);
          expect(outer[0]!.contactLostAt).not.toBeNull();
          expect(inner[0]!.contactLostAt).not.toBeNull();
        },
        { timeout: 30_000 },
      );
      const operations = await database
        .selectFrom("agentOperations")
        .select("id")
        .where("connectionId", "=", AgentConnectionIdSchema.parse(binding.id))
        .where("tool", "=", "plugin_call")
        .where("createdAt", ">=", started)
        .execute();
      expect(operations).toHaveLength(1);
      // The engine comes back; the same key in a new invocation reads the same receipt, unknown,
      // and nothing runs again.
      await vi.waitFor(async () => expect(await run("count", {})).toBe(7), { timeout: 60_000 });
      const retried = (await run("slow", { key })) as {
        value?: { structuredContent?: Record<string, unknown> };
      };
      expect(retried.value?.structuredContent, JSON.stringify(retried)).toMatchObject({
        status: "unknown",
        operationId: operations[0]!.id,
      });
      expect(
        await database
          .selectFrom("pluginExecutions")
          .select("id")
          .where("connectionId", "=", binding.id)
          .where("createdAt", ">=", started)
          .execute(),
      ).toHaveLength(1);
    },
  );

  async function runRaw(tool: string, input: Record<string, string | number>) {
    return (
      await testRpcData(
        host.origin,
        "plugins.call",
        { pluginId, version: 1, tool, input, idempotencyKey: randomUUID() },
        owner(),
      )
    ).result;
  }
  function ownerSocket() {
    return new Promise<WebSocket>((resolve, reject) => {
      const url = new URL("/v1/realtime", host.origin.href.replace(/^http/u, "ws"));
      url.searchParams.set("opensteer_api_version", String(hostApiVersion));
      const socket = new WebSocket(url, {
        headers: { ...(host.ownerHeaders as Record<string, string>), origin: host.origin.origin },
      });
      socket.once("error", reject);
      // Only an attached session hears notices: attach, acknowledge each frame, and wait until
      // the Home says the shell is in sync.
      socket.on("message", (frame) => {
        const message = JSON.parse(frame.toString()) as {
          type?: string;
          subscriptionId?: string;
          generation?: number;
          throughSequence?: number;
        };
        if (message.throughSequence !== undefined)
          socket.send(
            JSON.stringify({
              type: "client.ack",
              subscriptionId: message.subscriptionId,
              generation: message.generation,
              throughSequence: message.throughSequence,
            }),
          );
        if (message.type === "host.synchronized") resolve(socket);
      });
      socket.once("open", () =>
        socket.send(
          JSON.stringify({
            type: "client.attach",
            apiVersion: hostApiVersion,
            generation: 1,
            interests: [],
            installed: {},
          }),
        ),
      );
    });
  }
});

/** The data notices for `pluginId` this owner socket hears, with when each arrived. */
function collect(socket: WebSocket, pluginId: string) {
  const heard = { data: [] as { at: number; message: unknown }[] };
  socket.on("message", (frame) => {
    const message = JSON.parse(frame.toString()) as {
      type?: string;
      dataPluginIds?: string[];
    };
    if (message.type === "host.plugins-changed" && message.dataPluginIds?.includes(pluginId))
      heard.data.push({ at: Date.now(), message });
  });
  return heard;
}

interface Created {
  readonly value: {
    readonly structuredContent: { readonly taskId: string; readonly runId: string };
  };
}

/** What a plugin tool returned; tools here answer with JSON text. */
function returned(result: unknown): unknown {
  // The owner's call answers with the tool's value; an agent's plugin_call with the engine's
  // record (a write's inside its receipt's data).
  const record = result as {
    status?: string;
    value?: unknown;
    data?: { execution?: { value?: { value?: unknown } } };
    execution?: { value?: { value?: unknown } };
  };
  if (record.status === "completed" && "value" in record) return record.value;
  const value = (record.data ?? record).execution?.value?.value;
  if (value === undefined) throw new Error(`No return value in ${JSON.stringify(result)}`);
  return value;
}
function answered(result: unknown): unknown {
  const value = returned(result);
  return typeof value === "string" ? JSON.parse(value) : value;
}
