import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import type { AgentGrant } from "@opensteer/core";
import { AgentConnectionStore } from "@opensteer/database";
import { cloneTestDatabase } from "@opensteer/database/test-support/database";
import { hostApiVersion } from "@opensteer/deployment-authority";
import { sql } from "kysely";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import { connectAgent } from "../runtime/connected-agent.test-support.js";
import {
  connectCallerMachine,
  startPrivateMachineHost,
} from "../runtime/private-machine-host.test-support.js";
import { testRpcData } from "../server/test-host-api-request.js";

interface PluginFixture {
  pluginFixtureFiles(revision: number): { readonly path: string; readonly content: string }[];
  pluginFixtureRegistry(
    waiting?: () => void,
    catalogFiles?: readonly { readonly path: string; readonly content: string }[],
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
    return JSON.stringify({ failed: { tag: error._tag, code: error.code, message: error.message } });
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
const own = mutation({ input: object({}) }, (ctx) => answer(() => ctx.opensteer.tools.call("count", {})));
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
// A write to a plugin through the connection: what a Supervised connection asks about.
const asking = mutation({ input: object({}) }, (ctx) =>
  answer(async () => {
    const found = await ctx.opensteer.home.tools.call("discover", { query: "Caller" });
    const item = found.structuredContent.items.find((entry) => entry.name === "Caller");
    return ctx.opensteer.home.tools.call("plugin_call", {
      calls: { path: item.id + ".signal", input: { count: 0 } },
    });
  }));
const flow = workflow({ input: object({ title: string() }) }, async (ctx, { title }) =>
  ctx.step.runMutation("create", home, {
    name: "opensteer_task_create",
    args: JSON.stringify({ mode: "async", message: "From a step", title }),
    key: "",
  }));
const start = mutation({ input: object({ title: string() }) }, async (ctx, { title }) =>
  (await ctx.workflows.start({ workflow: "flow", input: { title }, key: title })).id);
export default defineApp({}, {
  tools: router({ home, tools, signal, count, own, linger, start, asking }),
  workflows: { flow },
  schedules: {
    asked: userInterval({ hours: 1 }, asking, {}),
  },
});`;

integration("a plugin's code calling the Home through ctx.opensteer", () => {
  const close: (() => Promise<unknown>)[] = [];
  let host: Awaited<ReturnType<typeof startPrivateMachineHost>>;
  let pluginId: string;
  beforeAll(async () => {
    const database = await cloneTestDatabase("host");
    close.unshift(async () => database.drop?.());
    const { pluginFixtureFiles, pluginFixtureRegistry } = await pluginFixture();
    const registry = await pluginFixtureRegistry(undefined, pluginFixtureFiles(1));
    close.unshift(() => registry.close());
    host = await startPrivateMachineHost(database.url, {
      logger: false,
      pluginEngine: {
        npmRegistry: registry.origin,
        catalogUrl: `${registry.origin}/catalog`,
        selfOrigin: { origin: "https://api.fixture.invalid", address: registry.address },
      },
    });
    close.unshift(() => host.close());
    const machine = await connectCallerMachine(host, {
      name: "Home computer",
      token: host.hostingRunnerEnrollmentToken,
    });
    close.unshift(() => machine.close());
    const installed = (await host.runtime.plugins.install(
      {
        kind: "files",
        name: "Caller",
        files: [
          ...pluginFixtureFiles(1).filter((file) => file.path !== "index.ts"),
          { path: "index.ts", content: pluginSource },
        ],
      },
      { caller: "personal", mode: "automatic" } as never,
    )) as { status: string; plugin?: { id: string } };
    if (installed.status !== "installed")
      throw new Error(`The plugin did not build: ${JSON.stringify(installed)}`);
    pluginId = installed.plugin!.id;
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

  it("creates a task as the plugin's own connection, recording the attempt before the effect", async () => {
    await connect({
      grant: { scope: "selected", tasks: true, resources: [] },
      accessMode: "full-access",
    });
    const binding = await pluginConnection();
    expect(binding).toBeDefined();
    const created = await createTask("Plugin task");
    expect(created, JSON.stringify(created)).toHaveProperty("value");
    const [task, ...more] = await tasksTitled("Plugin task");
    expect(more).toEqual([]);
    // The task stands in the plugin connection's lineage, and its command receipt was written
    // before the task existed.
    expect(
      await host.store.database
        .selectFrom("threads")
        .select("originConnectionId")
        .where("id", "=", task!.id)
        .executeTakeFirstOrThrow(),
    ).toEqual({ originConnectionId: binding!.id });
    const receipt = await host.store.database
      .selectFrom("commands")
      .select("createdAt")
      .where("type", "=", "thread.create")
      .where("threadId", "=", task!.id)
      .executeTakeFirstOrThrow();
    expect(receipt.createdAt.getTime()).toBeLessThanOrEqual(task!.createdAt.getTime());
  });

  it("answers one keyed call once across invocations", async () => {
    const key = `same-${randomUUID()}`;
    const first = (await createTask("Keyed task", key)) as Created;
    const second = (await createTask("Keyed task", key)) as Created;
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
        message: "That item is unavailable.",
      },
    });
  });

  it(
    "asks the person for a Supervised schedule's call and runs it once when allowed",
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
      await vi.waitFor(async () => expect(await written()).toBe(1), { timeout: 15_000 });
      expect(await pending()).toEqual([]);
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
      await runRaw("start", { title: "Step task" });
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
        .where("type", "=", "thread.create")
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
        message: "That item is unavailable.",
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
        message: "That item is unavailable.",
      },
    });
    expect(await tasksTitled("After plugin disconnect")).toEqual([]);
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

/** What a plugin tool returned through the owner's call; tools here answer with JSON text. */
function returned(result: unknown): unknown {
  // A write answers with its execution record; a read answers with the execution itself.
  const record = result as {
    data?: { execution?: { value?: { value?: unknown } } };
    execution?: { value?: { value?: unknown } };
  };
  const value = (record.data ?? record).execution?.value?.value;
  if (value === undefined) throw new Error(`No return value in ${JSON.stringify(result)}`);
  return value;
}
function answered(result: unknown): unknown {
  const value = returned(result);
  return typeof value === "string" ? JSON.parse(value) : value;
}
