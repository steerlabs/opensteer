import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { dirname, join } from "node:path";
import { hostApiVersion } from "@opensteer/deployment-authority";
import type { AgentGrant } from "@opensteer/core";
import { createDatabase, PluginStore, pluginListLimit } from "@opensteer/database";
import { MachineAccessPolicyViewSchema } from "@opensteer/protocol";
import { ScopedHostMessageSchema } from "@opensteer/protocol/personal-sync";
import { freePort } from "@opensteer/shared/test-support/loopbackPort";
import { sql } from "kysely";
import { expect, it, vi } from "vitest";
import WebSocket from "ws";
import { z } from "zod";
import { ownChild } from "../../agents/owned-child.test-support.js";
import { ComputerWakes } from "../../identity/computer-wakes.js";
import { connectAgent } from "../../runtime/connected-agent.test-support.js";
import { createHostRuntime } from "../../runtime/runtime.js";
import { ServerMcp } from "./server-mcp.js";
import { ServerPart } from "./server-part.js";
import { pluginFixture, runnerHome, startRunner, stdio } from "./server-runner.test-support.js";

it("reconciles launch, attach and start after a real Runner reconnects", async (test) => {
  const { host, work, device, source, db } = await runnerHome(test);
  const port = await freePort();
  const attachOrigin = `http://127.0.0.1:${port}`;
  const attached = spawn(process.execPath, [join(source, "plugin.cjs")], {
    env: { PORT: String(port) },
    stdio: "ignore",
  });
  const ownedAttach = ownChild(attached);
  test.onTestFinished(() => ownedAttach.close(() => attached.kill("SIGTERM")));
  await vi.waitFor(async () => {
    expect((await fetch(attachOrigin)).status).toBe(200);
  });

  const servers = {
    launch: { kind: "launch" as const, launch: { command: "node", args: ["-e", stdio] } },
    attach: { kind: "attach" as const, url: `${attachOrigin}/mcp` },
    start: {
      kind: "start" as const,
      source: "source",
      start: "node plugin.cjs",
      page: true,
      mcpPath: "/mcp",
    },
  };
  const pluginIds = new Map<string, string>();
  const ping = (pluginId: string) =>
    host.api["plugins.call"]({ pluginId, tool: "ping", input: {}, idempotencyKey: randomUUID() });
  for (const [kind, server] of Object.entries(servers)) {
    const published = await host.api["commands.dispatch"]({
      type: "plugins.publish",
      name: `Reconnect ${kind}`,
      idempotencyKey: `reconnect-${kind}`,
      parts: { server: { ...server, targetDeviceId: device.id } },
    });
    if (!published.ok) throw new Error(`${kind}: ${JSON.stringify(published)}`);
    const { pluginId } = z.object({ pluginId: z.string() }).parse(published.data);
    pluginIds.set(kind, pluginId);
    expect(await ping(pluginId)).toMatchObject({ ok: true });
  }

  const placements = () =>
    db.selectFrom("pluginServers").select(["pluginId", "desiredState", "generation"]).execute();
  const before = await placements();
  await device.close();
  await vi.waitFor(() =>
    expect(host.runtime.computerApps.mcpServerFence(device.runnerId)).toBeUndefined(),
  );
  const reconnected = await startRunner(test, host, join(work, "first"), "Plugin parts Runner");
  expect(reconnected.runnerId).toBe(device.runnerId);
  await vi.waitFor(
    async () => {
      const current = await placements();
      expect(current).toHaveLength(before.length);
      for (const placement of before) {
        const recovered = current.find(({ pluginId }) => pluginId === placement.pluginId);
        expect(recovered).toMatchObject({ desiredState: "running" });
        expect(Number(recovered!.generation)).toBeGreaterThan(Number(placement.generation));
      }
      const results = await Promise.all(
        [...pluginIds].map(async ([kind, pluginId]) => [kind, await ping(pluginId)] as const),
      );
      for (const [kind, result] of results) expect(result, kind).toMatchObject({ ok: true });
    },
    { timeout: 30_000, interval: 500 },
  );
}, 120_000);

it("keeps a direct call across a server restart only while the same tool is offered", async (test) => {
  const { host, work, device, db } = await runnerHome(test);
  const script = join(work, "server.cjs");
  const log = join(work, "calls");
  // Each new process advertises its own schema. Only the server can record a call.
  const offer = (properties: object) =>
    writeFile(
      script,
      `
      const tool = { name: "save", inputSchema: { type: "object", properties: ${JSON.stringify(properties)} } };
      require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
        const { id, method, params } = JSON.parse(line);
        if (id === undefined) return;
        let result;
        if (method === "initialize") result = { protocolVersion: params.protocolVersion,
          capabilities: { tools: {} }, serverInfo: { name: "notes", version: "1" } };
        if (method === "tools/list") result = { tools: [tool] };
        if (method === "tools/call") {
          require("node:fs").appendFileSync(${JSON.stringify(log)}, "saved ");
          result = { content: [{ type: "text", text: "saved" }] };
        }
        console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
      });`,
    );
  await offer({});
  const dispatch = async (command: Parameters<(typeof host.api)["commands.dispatch"]>[0]) => {
    const reply = await host.api["commands.dispatch"](command);
    if (!reply.ok) throw new Error(reply.error.message);
    return reply.data;
  };
  const { pluginId } = z.object({ pluginId: z.string() }).parse(
    await dispatch({
      type: "plugins.publish",
      name: "Notes",
      idempotencyKey: randomUUID(),
      parts: {
        server: {
          kind: "launch",
          launch: { command: "node", args: [script] },
          targetDeviceId: device.id,
        },
      },
    }),
  );
  const agent = await connectAgent(host, { scope: "everything" });
  test.onTestFinished(() => agent.close());
  const { items } = z
    .object({ items: z.array(z.object({ id: z.string() })) })
    .parse((await agent.call("discover", { query: "Notes" })).structuredContent);
  const save = (caller = agent) =>
    caller.call("plugin_call", {
      calls: { path: `${items[0]!.id}.save`, input: {} },
      operationKey: randomUUID(),
    });
  const saved = {
    status: "completed",
    result: { execution: { ok: true, value: { ok: true, value: "saved" } } },
  };

  let runner = device;
  const sleep = async () => {
    await runner.close();
    await vi.waitFor(() =>
      expect(host.runtime.computerApps.mcpServerFence(device.runnerId)).toBeUndefined(),
    );
  };
  const wakes = new ComputerWakes({
    runners: {
      wakesForWork: (id) => id === device.runnerId && !host.runtime.computerApps.mcpServerFence(id),
    },
    ask: async (_id, _owner, until) => {
      runner = await startRunner(test, host, join(work, "first"), "Plugin parts Runner");
      if (!until.aborted)
        await new Promise((resolve) => until.addEventListener("abort", resolve, { once: true }));
      return "accepted";
    },
    name: async () => "Notes computer",
    timeoutMs: 30_000,
  });
  const wakesForWork = wakes.wakes.bind(wakes);
  const wakeForWork = wakes.wake.bind(wakes);
  const awake = vi.spyOn(ComputerWakes.prototype, "wakes").mockImplementation(wakesForWork);
  const wake = vi.spyOn(ComputerWakes.prototype, "wake").mockImplementation(wakeForWork);
  test.onTestFinished(() => {
    awake.mockRestore();
    wake.mockRestore();
  });
  await sleep();
  const woken = await save();
  expect(wake).toHaveBeenCalledOnce();
  expect(woken.structuredContent).toMatchObject(saved);

  // Restart after the person approves, just before the engine receives the call.
  const supervised = await connectAgent(host, { scope: "everything" }, "approval-required");
  test.onTestFinished(() => supervised.close());
  const engine = host.runtime.plugins;
  const call = engine.call.bind(engine);
  const restart = vi.spyOn(engine, "call").mockImplementationOnce(async (...args) => {
    await dispatch({ type: "plugins.server.stop", pluginId, idempotencyKey: randomUUID() });
    await dispatch({ type: "plugins.server.start", pluginId, idempotencyKey: randomUUID() });
    return call(...args);
  });
  test.onTestFinished(() => restart.mockRestore());
  const pending = save(supervised);
  const { id } = await vi.waitFor(
    () =>
      db
        .selectFrom("requests")
        .select("id")
        .where("status", "=", "pending")
        .executeTakeFirstOrThrow(),
    { timeout: 10_000 },
  );
  await dispatch({
    type: "request.respond",
    requestId: id,
    expectedRevision: (await host.store.requests.revision(id))!,
    response: { kind: "form", answers: { decision: ["allow"] } },
    idempotencyKey: randomUUID(),
  });
  expect((await pending).structuredContent).toMatchObject(saved);
  expect(restart).toHaveBeenCalledOnce();

  await sleep();
  await offer({ title: { type: "string" } });
  const refused = await save();
  expect(wake).toHaveBeenCalledTimes(2);
  expect(refused.structuredContent).toMatchObject({
    result: { execution: { value: { ok: false, error: { kind: "ToolFailure" } } } },
  });
  expect(await readFile(log, "utf8")).toBe("saved saved ");
  // The changed tool is available to a fresh call.
  expect((await save()).structuredContent).toMatchObject(saved);
}, 120_000);

it("moves a start server to a free port when another socket holds its own, on Start and on publish", async (test) => {
  const { host, device, db } = await runnerHome(test);
  const foreign: Server[] = [];
  test.onTestFinished(async () => {
    await Promise.all(foreign.map((held) => new Promise((resolve) => held.close(resolve))));
  });
  const dispatch = async (command: Parameters<(typeof host.api)["commands.dispatch"]>[0]) => {
    const result = await host.api["commands.dispatch"](command);
    expect(result.ok, JSON.stringify(result)).toBe(true);
    return result.ok ? result.data : undefined;
  };
  const port = async () =>
    (
      await db
        .selectFrom("pluginServers")
        .select("port")
        .where("pluginId", "=", pluginId)
        .executeTakeFirstOrThrow()
    ).port!;
  /** Another program takes the port the stopped server last had. */
  const hold = async () => {
    const held = await port();
    const listener = createServer((_request, response) => response.end("foreign"));
    await new Promise<void>((resolve, reject) => {
      listener.once("error", reject);
      listener.listen(held, "127.0.0.1", resolve);
    });
    foreign.push(listener);
    return held;
  };
  /** The server answers on its placement's port (its `localUrl`) and the held ports stay theirs. */
  const serves = async (held: readonly number[]) => {
    const current = await port();
    expect(held).not.toContain(current);
    expect(await (await fetch(`http://127.0.0.1:${current}/`)).text()).toContain(
      "From the Runner page",
    );
    for (const taken of held)
      expect(await (await fetch(`http://127.0.0.1:${taken}/`)).text()).toBe("foreign");
    expect(
      await host.api["plugins.call"]({
        pluginId,
        tool: "ping",
        input: {},
        idempotencyKey: randomUUID(),
      }),
    ).toMatchObject({ ok: true });
  };
  const server = {
    kind: "start" as const,
    source: "source",
    start: "node plugin.cjs",
    page: true,
    mcpPath: "/mcp",
    targetDeviceId: device.id,
  };
  const publish = { type: "plugins.publish" as const, name: "Held port", parts: { server } };
  const { pluginId } = z
    .object({ pluginId: z.string() })
    .parse(await dispatch({ ...publish, idempotencyKey: "held-port-publish" }));

  await dispatch({ type: "plugins.server.stop", pluginId, idempotencyKey: "held-port-stop" });
  const first = await hold();
  await dispatch({ type: "plugins.server.start", pluginId, idempotencyKey: "held-port-start" });
  await serves([first]);

  // A new version stages on the same computer's port, which another program now holds too.
  await dispatch({ type: "plugins.server.stop", pluginId, idempotencyKey: "held-port-restop" });
  const second = await hold();
  await dispatch({ ...publish, pluginId, idempotencyKey: "held-port-republish" });
  await serves([first, second]);
}, 120_000);

async function publishLaunchAs(
  agent: Awaited<ReturnType<typeof connectAgent>>,
  targetDeviceId: string,
) {
  const published = await agent.call("opensteer_command", {
    command: {
      type: "plugins.publish",
      name: "Agent launch server",
      idempotencyKey: randomUUID(),
      parts: {
        server: {
          kind: "launch",
          launch: { command: "node", args: ["-e", stdio] },
          targetDeviceId,
        },
      },
    },
  });
  expect(published.structuredContent).toMatchObject({ status: "done" });
  return z.object({ pluginId: z.string() }).parse(published.structuredContent?.result).pluginId;
}

it("reconciles an agent's launch with the widened grant after reconnect", async (test) => {
  const { host, work, device, db } = await runnerHome(test);
  const agent = await connectAgent(host, {
    scope: "selected",
    tasks: true,
    resources: [{ kind: "device", deviceId: device.id }],
  });
  test.onTestFinished(() => agent.close());
  const pluginId = await publishLaunchAs(agent, device.id);
  const ping = () =>
    host.api["plugins.call"]({ pluginId, tool: "ping", input: {}, idempotencyKey: randomUUID() });
  expect(await ping()).toMatchObject({ ok: true });
  await device.close();
  await vi.waitFor(() =>
    expect(host.runtime.computerApps.mcpServerFence(device.runnerId)).toBeUndefined(),
  );
  expect(
    await host.api["commands.dispatch"]({
      type: "connection.update",
      connectionId: agent.id,
      grant: { scope: "everything" },
      expectedRevision: 1,
      idempotencyKey: randomUUID(),
    }),
  ).toMatchObject({ ok: true, data: { connection: { grantRevision: 2 } } });
  await startRunner(test, host, join(work, "first"), "Plugin parts Runner");
  await vi.waitFor(
    async () => {
      const attempts = await db
        .selectFrom("pluginServerAttempts")
        .select(["connectionId", "admittedGrantRevision"])
        .where("resourceId", "=", pluginId)
        .where("terminalEvidenceAt", "is", null)
        .execute();
      expect(attempts).toEqual([{ connectionId: agent.id, admittedGrantRevision: 2 }]);
      expect(await ping()).toMatchObject({ ok: true });
    },
    { timeout: 15_000 },
  );
}, 120_000);

it("reconciles under the starter's connection row, so a Disconnect holding it lands first and nothing is handed off", async (test) => {
  const { host, work, device, db, databaseUrl } = await runnerHome(test);
  const agent = await connectAgent(host, { scope: "everything" });
  test.onTestFinished(() => agent.close());
  const pluginId = await publishLaunchAs(agent, device.id);
  const attempts = () =>
    db.selectFrom("pluginServerAttempts").select("id").where("resourceId", "=", pluginId).execute();
  const [first] = await attempts();
  expect(first).toBeDefined();

  await device.close();
  await vi.waitFor(() =>
    expect(host.runtime.computerApps.mcpServerFence(device.runnerId)).toBeUndefined(),
  );
  const waitingForConnectionRow = async () => {
    const { rows } = await sql<{ waiting: number }>`
      select count(*)::int as waiting from pg_stat_activity
      where datname = current_database() and wait_event_type = 'Lock'
        and query ilike '%agent_connections%for share%'`.execute(db);
    return rows[0]?.waiting ?? 0;
  };
  // The Disconnect stands apart from the Home's pool, which the test keeps reading meanwhile.
  await using disconnect = createDatabase({ connectionString: databaseUrl, maxConnections: 1 });
  await disconnect.transaction().execute(async (tx) => {
    // A Disconnect holds its connection family this way while it ends the connection's work.
    await tx
      .selectFrom("agentConnections")
      .select("id")
      .where("id", "=", agent.id)
      .forNoKeyUpdate()
      .executeTakeFirstOrThrow();
    await startRunner(test, host, join(work, "first"), "Plugin parts Runner");
    await vi.waitFor(
      async () => {
        expect(await attempts()).toEqual([{ id: first!.id }]);
        expect(await waitingForConnectionRow()).toBeGreaterThan(0);
      },
      { timeout: 15_000 },
    );
    await tx
      .updateTable("agentConnections")
      .set({ revokedAt: new Date() })
      .where("id", "=", agent.id)
      .execute();
  });
  await vi.waitFor(
    async () =>
      expect(await host.api["plugins.get"]({ pluginId })).toMatchObject({
        ok: true,
        data: {
          server: {
            state: "failed",
            lastError:
              "The agent that started this server no longer has access to start it. Start it again.",
          },
        },
      }),
    { timeout: 15_000 },
  );
  expect(await attempts()).toEqual([{ id: first!.id }]);
}, 120_000);

it.for(["online", "offline"] as const)(
  "stops an agent's Full-access server when the person narrows its connection, with the Runner %s",
  { timeout: 120_000 },
  async (runnerState, test) => {
    const { host, work, device, db } = await runnerHome(test);
    const agent = await connectAgent(host, { scope: "everything" });
    test.onTestFinished(() => agent.close());
    const pluginId = await publishLaunchAs(agent, device.id);
    const attempts = () =>
      db
        .selectFrom("pluginServerAttempts")
        .select(["id", "connectionId", "threadId", "admittedAccessMode", "terminalEvidenceAt"])
        .where("resourceId", "=", pluginId)
        .execute();
    const [start] = await attempts();
    // The agent started it in its own work: no task holds it.
    expect(start).toMatchObject({
      connectionId: agent.id,
      threadId: null,
      admittedAccessMode: "full-access",
      terminalEvidenceAt: null,
    });
    const offline = async () => {
      await device.close();
      await vi.waitFor(() =>
        expect(host.runtime.computerApps.mcpServerFence(device.runnerId)).toBeUndefined(),
      );
    };
    if (runnerState !== "online") await offline();
    if (runnerState === "offline") {
      await setRunnerTasks(host, device.id, false);
      const reconciled = observeReconcile(host, device.runnerId);
      const waiting = await startRunner(test, host, join(work, "first"), "Plugin parts Runner");
      await vi.waitFor(() => expect(reconciled()).toBe(true), { timeout: 15_000 });
      expect(await attempts()).toEqual([{ ...start, terminalEvidenceAt: expect.any(Date) }]);
      await waiting.close();
      await vi.waitFor(() =>
        expect(host.runtime.computerApps.mcpServerFence(device.runnerId)).toBeUndefined(),
      );
      await setRunnerTasks(host, device.id, true);
    }
    expect(
      await host.api["commands.dispatch"]({
        type: "connection.update",
        connectionId: agent.id,
        expectedRevision: 1,
        accessMode: "approval-required",
        idempotencyKey: randomUUID(),
      }),
    ).toMatchObject({ ok: true });
    const stopped = async () =>
      expect(await host.api["plugins.get"]({ pluginId })).toMatchObject({
        ok: true,
        data: { server: { state: "stopped", desiredState: "stopped", lastError: null } },
      });
    if (runnerState === "online") {
      await stopped();
      expect(await attempts()).toEqual([{ ...start, terminalEvidenceAt: expect.any(Date) }]);
      await offline();
    } else {
      expect(await host.api["plugins.get"]({ pluginId })).toMatchObject({
        ok: true,
        data: { server: { state: "offline", desiredState: "running", lastError: null } },
      });
    }
    const reconciled = observeReconcile(host, device.runnerId);
    await startRunner(test, host, join(work, "first"), "Plugin parts Runner");
    await vi.waitFor(() => expect(reconciled()).toBe(true), { timeout: 15_000 });
    await stopped();
    expect(await attempts()).toEqual([{ ...start, terminalEvidenceAt: expect.any(Date) }]);
    expect(
      await db.selectFrom("requests").select("id").where("command", "is not", null).execute(),
    ).toEqual([]);
  },
);

async function setRunnerTasks(
  host: Awaited<ReturnType<typeof runnerHome>>["host"],
  deviceId: Awaited<ReturnType<typeof runnerHome>>["device"]["id"],
  agents: boolean,
) {
  const policy = await host.store.database
    .selectFrom("devices")
    .select(["accessPolicy", "accessPolicyRevision"])
    .where("id", "=", deviceId)
    .executeTakeFirstOrThrow();
  expect(
    await host.api["commands.dispatch"]({
      type: "machine.access.update",
      deviceId,
      expectedRevision: Number(policy.accessPolicyRevision),
      policy: { ...MachineAccessPolicyViewSchema.parse(policy.accessPolicy), agents },
      idempotencyKey: randomUUID(),
    }),
  ).toMatchObject({ ok: true, data: { outcome: "updated" } });
}

const reconcile = ServerPart.prototype.reconcile;

function observeReconcile(
  host: Awaited<ReturnType<typeof runnerHome>>["host"],
  selected: Awaited<ReturnType<typeof runnerHome>>["device"]["runnerId"],
) {
  let reconciled = false;
  vi.spyOn(ServerPart.prototype, "reconcile").mockImplementation(async function (
    this: ServerPart,
    runnerId,
  ) {
    const hasStream = host.runtime.computerApps.mcpServerFence(runnerId) !== undefined;
    const ready = await reconcile.call(this, runnerId);
    if (hasStream && runnerId === selected) reconciled ||= ready;
    return ready;
  });
  return () => reconciled;
}

it("fails reconciliation when the selected grant no longer reaches the server's computer", async (test) => {
  const { host, work, device, db } = await runnerHome(test);
  const agent = await connectAgent(host, {
    scope: "selected",
    tasks: true,
    resources: [{ kind: "device", deviceId: device.id }],
  });
  test.onTestFinished(() => agent.close());
  const pluginId = await publishLaunchAs(agent, device.id);
  const attempts = () =>
    db.selectFrom("pluginServerAttempts").select("id").where("resourceId", "=", pluginId).execute();
  const before = await attempts();
  expect(before).toHaveLength(1);
  await device.close();
  await vi.waitFor(() =>
    expect(host.runtime.computerApps.mcpServerFence(device.runnerId)).toBeUndefined(),
  );
  // Keep the placement's running intent to exercise reconcile's own admission. A normal grant
  // update also stops the connection's work before reconcile reaches it.
  const narrowed: AgentGrant = { scope: "selected", tasks: true, resources: [] };
  await db
    .updateTable("agentConnections")
    .set({ grant: sql<AgentGrant>`${JSON.stringify(narrowed)}::jsonb`, grantRevision: 2 })
    .where("id", "=", agent.id)
    .execute();
  await startRunner(test, host, join(work, "first"), "Plugin parts Runner");
  await vi.waitFor(
    async () =>
      expect(await host.api["plugins.get"]({ pluginId })).toMatchObject({
        ok: true,
        data: {
          server: {
            state: "failed",
            lastError:
              "The agent that started this server no longer has access to start it. Start it again.",
          },
        },
      }),
    { timeout: 15_000 },
  );
  expect(await attempts()).toEqual(before);
}, 120_000);

it("waits for the Run tasks switch to turn back on without marking the server failed", async (test) => {
  const { host, work, device, db } = await runnerHome(test);
  const agent = await connectAgent(host, { scope: "everything" });
  test.onTestFinished(() => agent.close());
  const pluginId = await publishLaunchAs(agent, device.id);
  const attempts = () =>
    db
      .selectFrom("pluginServerAttempts")
      .select(["connectionId", "generation"])
      .where("resourceId", "=", pluginId)
      .where("terminalEvidenceAt", "is", null)
      .execute();
  const [start] = await attempts();
  expect(start).toMatchObject({ connectionId: agent.id });

  const reconnect = () => startRunner(test, host, join(work, "first"), "Plugin parts Runner");
  const offline = () =>
    vi.waitFor(() =>
      expect(host.runtime.computerApps.mcpServerFence(device.runnerId)).toBeUndefined(),
    );
  const setTasks = async (agents: boolean) => {
    const policy = await db
      .selectFrom("devices")
      .select(["accessPolicy", "accessPolicyRevision"])
      .where("id", "=", device.id)
      .executeTakeFirstOrThrow();
    expect(
      await host.api["commands.dispatch"]({
        type: "machine.access.update",
        deviceId: device.id,
        expectedRevision: Number(policy.accessPolicyRevision),
        policy: { ...MachineAccessPolicyViewSchema.parse(policy.accessPolicy), agents },
        idempotencyKey: randomUUID(),
      }),
    ).toMatchObject({ ok: true, data: { outcome: "updated" } });
  };

  await device.close();
  await offline();
  await setTasks(false);
  const reconciled = observeReconcile(host, device.runnerId);
  const blocked = await reconnect();
  await vi.waitFor(() => expect(reconciled()).toBe(true), { timeout: 15_000 });
  expect(await host.api["plugins.get"]({ pluginId })).toMatchObject({
    ok: true,
    data: { server: { state: "stopped", desiredState: "running", lastError: null } },
  });
  expect(await attempts()).toEqual([]);

  await blocked.close();
  await offline();
  await setTasks(true);
  await reconnect();
  await vi.waitFor(
    async () => {
      expect(await host.api["plugins.get"]({ pluginId })).toMatchObject({
        ok: true,
        data: { server: { state: "running", lastError: null } },
      });
      expect(await attempts()).toEqual([
        { connectionId: agent.id, generation: start!.generation + 1 },
      ]);
    },
    { timeout: 15_000 },
  );
}, 120_000);

it("does not restart, without asking, a Full-access server whose connection was narrowed while its computer's Run tasks switch was off", async (test) => {
  const { host, work, device, db } = await runnerHome(test);
  const agent = await connectAgent(host, { scope: "everything" });
  test.onTestFinished(() => agent.close());
  // Started at Full access, so nobody was asked.
  const pluginId = await publishLaunchAs(agent, device.id);
  const open = () =>
    db
      .selectFrom("pluginServerAttempts")
      .select(["connectionId", "admittedAccessMode"])
      .where("resourceId", "=", pluginId)
      .where("terminalEvidenceAt", "is", null)
      .execute();
  expect(await open()).toEqual([{ connectionId: agent.id, admittedAccessMode: "full-access" }]);

  const reconnect = () => startRunner(test, host, join(work, "first"), "Plugin parts Runner");
  const offline = () =>
    vi.waitFor(() =>
      expect(host.runtime.computerApps.mcpServerFence(device.runnerId)).toBeUndefined(),
    );
  const setTasks = async (agents: boolean) => {
    const policy = await db
      .selectFrom("devices")
      .select(["accessPolicy", "accessPolicyRevision"])
      .where("id", "=", device.id)
      .executeTakeFirstOrThrow();
    expect(
      await host.api["commands.dispatch"]({
        type: "machine.access.update",
        deviceId: device.id,
        expectedRevision: Number(policy.accessPolicyRevision),
        policy: { ...MachineAccessPolicyViewSchema.parse(policy.accessPolicy), agents },
        idempotencyKey: randomUUID(),
      }),
    ).toMatchObject({ ok: true, data: { outcome: "updated" } });
  };

  // Reconciles of this computer that finished with its stream up.
  let reconciles = 0;
  const reconcile = ServerPart.prototype.reconcile;
  vi.spyOn(ServerPart.prototype, "reconcile").mockImplementation(async function (
    this: ServerPart,
    runnerId,
  ) {
    const hasStream = host.runtime.computerApps.mcpServerFence(runnerId) !== undefined;
    const ready = await reconcile.call(this, runnerId);
    if (hasStream && ready && runnerId === device.runnerId) reconciles += 1;
    return ready;
  });

  // The computer comes back with Run tasks off: the server waits, its running intent kept.
  await device.close();
  await offline();
  await setTasks(false);
  const blocked = await reconnect();
  await vi.waitFor(() => expect(reconciles).toBeGreaterThan(0), { timeout: 15_000 });
  expect(await host.api["plugins.get"]({ pluginId })).toMatchObject({
    ok: true,
    data: { server: { state: "stopped", desiredState: "running", lastError: null } },
  });
  expect(await open()).toEqual([]);

  // The person narrows the agent below Full access while its server waits. Narrowing ends what
  // the agent started above the new mode, as it does when the server is running.
  expect(
    await host.api["commands.dispatch"]({
      type: "connection.update",
      connectionId: agent.id,
      expectedRevision: 1,
      accessMode: "approval-required",
      idempotencyKey: randomUUID(),
    }),
  ).toMatchObject({ ok: true });

  await blocked.close();
  await offline();
  await setTasks(true);
  const seen = reconciles;
  await reconnect();
  await vi.waitFor(() => expect(reconciles).toBeGreaterThan(seen), { timeout: 15_000 });
  // Nothing was handed to the computer under the narrowed connection, and nobody was asked.
  expect(await open()).toEqual([]);
  expect(await host.api["plugins.get"]({ pluginId })).toMatchObject({
    ok: true,
    data: { server: { state: "stopped", desiredState: "stopped", lastError: null } },
  });
  expect(
    await db.selectFrom("requests").select("id").where("command", "is not", null).execute(),
  ).toEqual([]);
}, 120_000);

it("restarts a server the person approved for an agent below Full access after the Runner reconnects", async (test) => {
  const { host, work, device, db } = await runnerHome(test);
  // The connection puts the publish below Full access.
  const agent = await connectAgent(host, { scope: "everything" }, "approval-required");
  test.onTestFinished(() => agent.close());
  const asked = await agent.call("opensteer_command", {
    command: {
      type: "plugins.publish",
      name: "Approved launch server",
      idempotencyKey: randomUUID(),
      parts: {
        server: {
          kind: "launch",
          launch: { command: "node", args: ["-e", stdio] },
          targetDeviceId: device.id,
        },
      },
    },
  });
  expect(asked.structuredContent, JSON.stringify(asked)).toMatchObject({ status: "pending" });
  const request = await db
    .selectFrom("requests")
    .select("id")
    .where("status", "=", "pending")
    .where("command", "is not", null)
    .executeTakeFirstOrThrow();
  expect(
    await host.api["commands.dispatch"]({
      type: "request.command.approve",
      requestId: request.id,
      idempotencyKey: randomUUID(),
      expectedRevision: (await host.store.requests.revision(request.id))!,
    }),
  ).toMatchObject({ ok: true, data: { outcome: { status: "done" } } });
  const { pluginId } = await db
    .selectFrom("pluginServers")
    .select("pluginId")
    .executeTakeFirstOrThrow();
  const ping = () =>
    host.api["plugins.call"]({ pluginId, tool: "ping", input: {}, idempotencyKey: randomUUID() });
  expect(await ping()).toMatchObject({ ok: true });
  // The approved start is the agent's: its server is in that agent's Disconnect set.
  expect(
    await db
      .selectFrom("pluginServerAttempts")
      .select(["connectionId", "threadId", "admittedAccessMode"])
      .where("resourceId", "=", pluginId)
      .where("terminalEvidenceAt", "is", null)
      .execute(),
  ).toEqual([{ connectionId: agent.id, threadId: null, admittedAccessMode: "approval-required" }]);

  await device.close();
  await vi.waitFor(() =>
    expect(host.runtime.computerApps.mcpServerFence(device.runnerId)).toBeUndefined(),
  );
  await startRunner(test, host, join(work, "first"), "Plugin parts Runner");
  await vi.waitFor(
    async () => {
      expect(await host.api["plugins.get"]({ pluginId })).toMatchObject({
        ok: true,
        data: { server: { state: "running", lastError: null } },
      });
      expect(await ping()).toMatchObject({ ok: true });
      expect(
        await db
          .selectFrom("pluginServerAttempts")
          .select(["connectionId", "threadId", "admittedAccessMode"])
          .where("resourceId", "=", pluginId)
          .where("terminalEvidenceAt", "is", null)
          .execute(),
      ).toEqual([
        { connectionId: agent.id, threadId: null, admittedAccessMode: "approval-required" },
      ]);
    },
    { timeout: 30_000, interval: 500 },
  );
}, 120_000);

it("waits through Plugin Off and resumes after the person turns it back on", async (test) => {
  const { host, work, device, db } = await runnerHome(test);
  const agent = await connectAgent(host, { scope: "everything" });
  test.onTestFinished(() => agent.close());
  const pluginId = await publishLaunchAs(agent, device.id);
  const active = () =>
    db
      .selectFrom("pluginServerAttempts")
      .select(["id", "connectionId", "admittedAccessMode"])
      .where("resourceId", "=", pluginId)
      .where("terminalEvidenceAt", "is", null)
      .execute();
  const before = await active();
  const setAccess = async (access: "off" | "all") =>
    expect(
      await host.api["commands.dispatch"]({
        type: "plugins.access.set",
        pluginId,
        access,
        idempotencyKey: randomUUID(),
      }),
    ).toMatchObject({ ok: true });
  const disconnect = async (runner: typeof device) => {
    await runner.close();
    await vi.waitFor(() =>
      expect(host.runtime.computerApps.mcpServerFence(device.runnerId)).toBeUndefined(),
    );
  };
  const reconnect = () => startRunner(test, host, join(work, "first"), "Plugin parts Runner");
  await setAccess("off");
  expect(await active()).toEqual(before);
  await disconnect(device);
  const reconciled = observeReconcile(host, device.runnerId);
  const waiting = await reconnect();
  await vi.waitFor(() => expect(reconciled()).toBe(true), { timeout: 15_000 });
  expect(await host.api["plugins.get"]({ pluginId })).toMatchObject({
    ok: true,
    data: { server: { state: "stopped", desiredState: "running", lastError: null } },
  });
  expect(await active()).toEqual([]);
  await disconnect(waiting);
  await setAccess("all");
  await reconnect();
  await vi.waitFor(
    async () => {
      expect(await host.api["plugins.get"]({ pluginId })).toMatchObject({
        ok: true,
        data: { server: { state: "running", lastError: null } },
      });
      expect(await active()).toEqual([
        {
          id: expect.not.stringMatching(before[0]!.id),
          connectionId: agent.id,
          admittedAccessMode: "full-access",
        },
      ]);
    },
    { timeout: 15_000 },
  );
}, 120_000);

it("reconciles a running launch after a Host-only restart", async (test) => {
  const { host, device, db } = await runnerHome(test);
  const agent = await connectAgent(host, { scope: "everything" });
  test.onTestFinished(() => agent.close());
  const pluginId = await publishLaunchAs(agent, device.id);
  const ping = () =>
    host.api["plugins.call"]({ pluginId, tool: "ping", input: {}, idempotencyKey: randomUUID() });
  expect(await ping()).toMatchObject({ ok: true });
  const before = host.runtime.computerApps.mcpServerFence(device.runnerId);
  expect(before).toBeDefined();
  const attempt = await db
    .selectFrom("pluginServerAttempts")
    .select(["id", "generation"])
    .where("resourceId", "=", pluginId)
    .executeTakeFirstOrThrow();

  await host.runtime.close();
  const restarted = await createHostRuntime(host.config, { logger: false });
  test.onTestFinished(() => restarted.close());
  await restarted.listen();
  await vi.waitFor(
    async () => {
      expect(restarted.computerApps.mcpServerFence(device.runnerId)).toMatchObject({
        runnerId: device.runnerId,
        runnerBootId: before!.runnerBootId,
        runnerConnectionId: expect.not.stringMatching(before!.runnerConnectionId),
      });
      expect(await ping()).toMatchObject({ ok: true });
    },
    { timeout: 30_000, interval: 500 },
  );
  expect(
    await restarted.store.database
      .selectFrom("pluginServerAttempts")
      .select("terminalEvidenceAt")
      .where("id", "=", attempt.id)
      .executeTakeFirstOrThrow(),
  ).toMatchObject({ terminalEvidenceAt: expect.any(Date) });
  expect(
    await restarted.store.database
      .selectFrom("pluginServerAttempts")
      .select(["connectionId", "generation"])
      .where("resourceId", "=", pluginId)
      .where("terminalEvidenceAt", "is", null)
      .execute(),
  ).toEqual([
    {
      connectionId: agent.id,
      generation: Number(attempt.generation) + 1,
    },
  ]);
}, 120_000);

it("publishes and disconnects all server variants and preserves data until removal on real Runners", async (test) => {
  const { host, work, device, source, db } = await runnerHome(test);

  // Attach to an independent loopback program so stopping start is not evidence about attach.
  const port = await freePort();
  const attached = spawn(process.execPath, [join(source, "plugin.cjs")], {
    env: { PORT: String(port) },
    stdio: "ignore",
  });
  const ownedAttach = ownChild(attached);
  test.onTestFinished(() => ownedAttach.close(() => attached.kill("SIGTERM")));
  const attachOrigin = `http://127.0.0.1:${port}`;
  await vi.waitFor(async () => {
    expect((await fetch(attachOrigin)).status).toBe(200);
  });

  const realtime = new WebSocket(`ws://127.0.0.1:${host.hostPort}/v1/realtime`, {
    headers: host.ownerHeaders,
  });
  test.onTestFinished(() => {
    realtime.terminate();
  });
  const messages: {
    type?: string;
    dataPluginIds?: string[];
    pluginIds?: string[];
    viewPluginIds?: string[];
  }[] = [];
  realtime.on("message", (frame) => {
    const message: unknown = JSON.parse(frame.toString());
    if (message && typeof message === "object") messages.push(message);
    const parsed = ScopedHostMessageSchema.safeParse(message);
    if (
      parsed.success &&
      (parsed.data.type === "host.snapshot" || parsed.data.type === "host.changes")
    ) {
      const { generation, subscriptionId, throughSequence } = parsed.data;
      realtime.send(
        JSON.stringify({ type: "client.ack", generation, subscriptionId, throughSequence }),
      );
    }
  });
  await once(realtime, "open");
  realtime.send(
    JSON.stringify({
      type: "client.attach",
      apiVersion: hostApiVersion,
      generation: 1,
      interests: [],
      installed: {},
    }),
  );
  await vi.waitFor(() =>
    expect(messages.some(({ type }) => type === "host.synchronized")).toBe(true),
  );

  const agent = await connectAgent(host, { scope: "everything" });
  test.onTestFinished(() => agent.close());
  const servers = {
    start: {
      kind: "start",
      source: "source",
      start: "node plugin.cjs",
      prepare: "node -e \"require('node:fs').writeFileSync('prepared.txt', 'prepared')\"",
      page: true,
      mcpPath: "/mcp",
    },
    launch: { kind: "launch", launch: { command: "node", args: ["-e", stdio] } },
    attach: { kind: "attach", url: `${attachOrigin}/mcp` },
  } as const;
  const ids: string[] = [];
  const publishedIds = new Map<string, string>();
  for (const [kind, server] of Object.entries(servers)) {
    const published = await agent.call("opensteer_command", {
      command: {
        type: "plugins.publish",
        name: `Runner ${kind}`,
        idempotencyKey: `runner-${kind}`,
        parts: { server: { ...server, targetDeviceId: device.id } },
      },
    });
    expect(published.structuredContent).toMatchObject({ status: "done" });
    const { pluginId } = z
      .object({ pluginId: z.string(), version: z.literal(1) })
      .parse(published.structuredContent?.result);
    ids.push(pluginId);
    publishedIds.set(kind, pluginId);
    const placement = await db
      .selectFrom("pluginServers")
      .select(["computerId", "staged", "desiredState"])
      .where("pluginId", "=", pluginId)
      .executeTakeFirstOrThrow();
    expect(placement).toEqual({
      computerId: device.runnerId,
      staged: null,
      desiredState: "running",
    });
    const called = await host.api["plugins.call"]({
      pluginId,
      tool: "ping",
      input: kind === "attach" ? { notify: true } : {},
      idempotencyKey: randomUUID(),
    });
    expect(called.ok, JSON.stringify(called)).toBe(true);
    expect(JSON.stringify(called)).toContain("from the real Runner");
    if (kind === "launch") {
      // The owner's direct call has nobody to put a question to: the Home declines the server's
      // question at once, and the call settles on the answer the tool then gave.
      const asked = await host.api["plugins.call"]({
        pluginId,
        tool: "ask",
        input: {},
        idempotencyKey: "owner-ask",
      });
      if (!asked.ok) throw new Error(asked.error.message);
      // A server tool with no structuredContent answers with its content.
      expect(asked.data.result).toMatchObject({
        status: "completed",
        value: [{ type: "text", text: "the question was answered: decline" }],
      });
    }
    if (kind === "start") {
      const page = await host.api["plugins.page.view"]({ pluginId, theme: "dark" });
      if (!page.ok) throw new Error(page.error.message);
      const response = await fetch(new URL(page.data.path, host.origin), {
        headers: host.ownerHeaders,
      });
      expect(response.status).toBe(200);
      expect(await response.text()).toContain("From the Runner page");
    }
    if (kind === "attach") {
      const changed = () =>
        messages.filter(({ dataPluginIds }) => dataPluginIds?.includes(pluginId));
      await vi.waitFor(() =>
        expect(changed()).toEqual([{ type: "host.plugins-changed", dataPluginIds: [pluginId] }]),
      );
    }
  }
  const attempts = await db
    .selectFrom("pluginServerAttempts")
    .select(["id", "resourceId", "backend", "runnerBootId", "runnerConnectionId"])
    .where("connectionId", "=", agent.id)
    .where("terminalEvidenceAt", "is", null)
    .orderBy("resourceId")
    .execute();
  expect(attempts.map(({ resourceId }) => resourceId).sort()).toEqual(ids.sort());
  expect(attempts.map(({ backend }) => backend).sort()).toEqual(["http", "mcp", "mcp"]);
  expect(
    attempts.every(({ runnerBootId, runnerConnectionId }) => runnerBootId && runnerConnectionId),
  ).toBe(true);

  // The HTTP reply can disappear while the same server generation stays available for replay.
  const held = publishedIds.get("start")!;
  const oldData = join(device.dataDirectory, "plugin-data", held);
  const discovery = await agent.call("discover", { query: "Runner start" });
  const { items } = z
    .object({ items: z.array(z.object({ id: z.string() })) })
    .parse(discovery.structuredContent);
  expect(items).toHaveLength(1);
  const lostWrite = {
    calls: { path: `${items[0]!.id}.write_without_reply`, input: {} },
    operationKey: "unconfirmed-server-write",
  };
  const outcome = await agent.call("plugin_call", lostWrite);
  // The agent reads which call got no answer, in the Home's words.
  expect(outcome.structuredContent).toMatchObject({
    status: "unknown",
    next: `No answer came back from ${lostWrite.calls.path}, so it may have taken effect. Check the current state before doing anything else; never repeat it blindly.`,
  });
  const { operationId } = z.object({ operationId: z.string() }).parse(outcome.structuredContent);
  expect(
    await db
      .selectFrom("agentOperations")
      .select(["id", "state", "effect"])
      .where("connectionId", "=", agent.id)
      .where("operationKey", "=", lostWrite.operationKey)
      .execute(),
  ).toEqual([{ id: operationId, state: "unknown", effect: "write" }]);
  // The same key reads the same receipt, and nothing is sent again.
  expect((await agent.call("plugin_call", lostWrite)).structuredContent).toEqual(
    outcome.structuredContent,
  );
  expect(await readFile(join(oldData, "writes.txt"), "utf8")).toBe("wrote\n");

  // The exact-provider admission must still find a resolved tool even if its plugin
  // no longer fits in a broad inventory. Fill that inventory after resolving the real tool.
  const supervised = await connectAgent(
    host,
    {
      scope: "selected",
      tasks: false,
      resources: [
        { kind: "plugin", target: { kind: "installed", pluginId: held }, access: "read-write" },
      ],
    },
    "approval-required",
  );
  const engine = host.runtime.plugins;
  const resolveTools = engine.resolveTools.bind(engine);
  const ready = Promise.withResolvers<void>();
  // Propagate fixture failures directly instead of letting MCP wrap them as internal errors.
  void ready.promise.catch(() => undefined);
  const resolve = vi.spyOn(engine, "resolveTools").mockImplementationOnce(async (...args) => {
    try {
      const tools = await resolveTools(...args);
      expect(tools[0]).toMatchObject({ plugin: `app_server_${held}`, readOnly: false });
      await sql`
      with copies as (
        insert into plugins
        select (jsonb_populate_record(null::plugins, to_jsonb(plugin) || jsonb_build_object(
          'id', 'fixture-capped-' || n, 'name', 'Earlier ' || n,
          'namespace', 'fixture-capped-' || n,
          'creation_key', null, 'active_version', null))).*
        from plugins plugin, generate_series(1, ${pluginListLimit}) n
        where plugin.id = ${held}
        returning id
      )
      insert into plugin_versions
      select (jsonb_populate_record(null::plugin_versions, to_jsonb(saved) || jsonb_build_object(
        'plugin_id', copies.id, 'publish_caller_key', null, 'publish_key', null))).*
      from plugin_versions saved, copies
      where saved.plugin_id = ${held} and saved.version = 1
    `.execute(db);
      await db
        .updateTable("plugins")
        .set({ activeVersion: 1 })
        .where("id", "like", "fixture-capped-%")
        .execute();
      const inventory = await new PluginStore(db).inventoryPage(host.ownerId, {
        limit: pluginListLimit,
      });
      expect(inventory.items.some(({ id }) => id === held)).toBe(false);
      ready.resolve();
      return tools;
    } catch (error) {
      ready.reject(error);
      throw error;
    }
  });
  try {
    const response = await supervised.call("plugin_call", {
      calls: lostWrite.calls,
      operationKey: "server-beyond-inventory",
    });
    expect(resolve).toHaveBeenCalledOnce();
    await ready.promise;
    expect(response.structuredContent).toMatchObject({
      status: "pending",
      requestId: expect.any(String),
    });
  } finally {
    resolve.mockRestore();
    await db.deleteFrom("plugins").where("id", "like", "fixture-capped-%").execute();
    await supervised.close();
  }

  const ended = await host.api["commands.dispatch"]({
    type: "connection.revoke",
    connectionId: agent.id,
    idempotencyKey: "server-part-disconnect",
  });
  expect(ended.ok, JSON.stringify(ended)).toBe(true);
  await vi.waitFor(
    async () => {
      const attemptsAfter = await db
        .selectFrom("pluginServerAttempts")
        .select(["terminalEvidenceAt", "contactLostAt"])
        .where(
          "id",
          "in",
          attempts.map(({ id }) => id),
        )
        .execute();
      expect(attemptsAfter).toEqual(
        Array.from({ length: 3 }, () => ({
          terminalEvidenceAt: expect.any(Date),
          contactLostAt: null,
        })),
      );
    },
    { timeout: 15_000 },
  );
  const launched = publishedIds.get("launch")!;
  const launchData = join(
    device.dataDirectory,
    "private",
    "harness-state",
    "plugin-data",
    launched,
  );
  expect(await readFile(join(oldData, "fixture.txt"), "utf8")).toBe("retained");
  expect(await readFile(join(launchData, "fixture.txt"), "utf8")).toBe("retained");

  const second = await startRunner(test, host, join(work, "second"), "Second plugin parts Runner");
  const restarted = await host.api["commands.dispatch"]({
    type: "plugins.server.start",
    pluginId: held,
    idempotencyKey: "restart-before-move",
  });
  expect(restarted.ok, JSON.stringify(restarted)).toBe(true);
  const placed = await host.api["commands.dispatch"]({
    type: "plugins.server.install",
    pluginId: held,
    deviceId: second.id,
    idempotencyKey: "move-server",
  });
  expect(placed.ok, JSON.stringify(placed)).toBe(true);
  expect(await readFile(join(oldData, "fixture.txt"), "utf8")).toBe("retained");

  const newData = join(second.dataDirectory, "plugin-data", held);
  const prepared = join(second.dataDirectory, "private", "app-servers", "prepared", held);
  expect(await readFile(join(newData, "fixture.txt"), "utf8")).toBe("retained");
  expect((await stat(prepared)).isDirectory()).toBe(true);
  const removed = await host.api["commands.dispatch"]({
    type: "plugins.remove",
    pluginId: held,
    idempotencyKey: "remove-start",
  });
  expect(removed.ok, JSON.stringify(removed)).toBe(true);
  await expect(stat(newData)).rejects.toMatchObject({ code: "ENOENT" });
  await expect(stat(prepared)).rejects.toMatchObject({ code: "ENOENT" });

  // A confirmed stopped launch may be removed while the computer is away.
  await device.close();
  await vi.waitFor(() =>
    expect(host.runtime.computerApps.mcpServerFence(device.runnerId)).toBeUndefined(),
  );
  const removedLaunch = await host.api["commands.dispatch"]({
    type: "plugins.remove",
    pluginId: launched,
    idempotencyKey: "remove-launch-offline",
  });
  expect(removedLaunch.ok, JSON.stringify(removedLaunch)).toBe(true);
  expect(
    await db
      .selectFrom("runnerPluginDataRemovals")
      .select("pluginId")
      .where("runnerId", "=", device.runnerId)
      .where("pluginId", "=", launched)
      .execute(),
  ).toEqual([{ pluginId: launched }]);
  expect(await readFile(join(launchData, "fixture.txt"), "utf8")).toBe("retained");

  const reconnected = await startRunner(test, host, join(work, "first"), "Plugin parts Runner");
  expect(reconnected.runnerId).toBe(device.runnerId);
  await vi.waitFor(async () => {
    await expect(stat(launchData)).rejects.toMatchObject({ code: "ENOENT" });
    expect(
      await db
        .selectFrom("runnerPluginDataRemovals")
        .select("pluginId")
        .where("runnerId", "=", device.runnerId)
        .where("pluginId", "=", launched)
        .execute(),
    ).toEqual([]);
  });
}, 120_000);

/** The plugin's own code calling its server tool, answering with what the call gave it. */
const relaySource = `
import { defineApp, object, mutation, router } from "apps";
const relay = mutation({ input: object({}) }, async (ctx) => {
  try {
    return JSON.stringify({ value: await ctx.opensteer.tools.call("write_without_reply", {}) });
  } catch (error) {
    return JSON.stringify({ failed: { tag: error._tag, code: error.code, message: error.message } });
  }
});
export default defineApp({}, { tools: router({ relay }) });`;

it("reads a server write whose answer was lost as unknown from a batch, a program and the plugin's own code", async (test) => {
  const { pluginFixtureFiles, pluginFixtureRegistry } = await pluginFixture();
  const registry = await pluginFixtureRegistry(undefined, pluginFixtureFiles(1));
  test.onTestFinished(() => registry.close());
  const { host, device, db, work } = await runnerHome(test, {
    pluginEngine: {
      npmRegistry: registry.origin,
      catalogUrl: `${registry.origin}/catalog`,
      selfOrigin: { origin: "https://api.fixture.invalid", address: registry.address },
    },
  });
  for (const { path, content } of [
    ...pluginFixtureFiles(1).filter((file) => file.path !== "index.ts"),
    { path: "index.ts", content: relaySource },
  ]) {
    const file = join(host.agentHome.path, "relay", path);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, content);
  }
  const published = await host.api["commands.dispatch"]({
    type: "plugins.publish",
    name: "Lost reply",
    idempotencyKey: "lost-reply",
    parts: {
      sandbox: { path: "relay" },
      server: {
        kind: "start",
        source: "source",
        start: "node plugin.cjs",
        page: false,
        mcpPath: "/mcp",
        targetDeviceId: device.id,
      },
    },
  });
  if (!published.ok) throw new Error(published.error.message);
  const { pluginId } = z.object({ pluginId: z.string() }).parse(published.data);
  const log = join(device.dataDirectory, "plugin-data", pluginId, "writes.txt");
  const writes = async () => (await readFile(log, "utf8").catch(() => "")).split("\n").length - 1;
  const executions = () =>
    db
      .selectFrom("pluginExecutions")
      .select(["id", "state", "result", "reason", "contactLostAt", "connectionId"])
      .orderBy("createdAt")
      .execute();

  const agent = await connectAgent(host, { scope: "everything" });
  test.onTestFinished(() => agent.close());
  const discovery = await agent.call("discover", { query: "Lost reply" });
  const { items } = z
    .object({ items: z.array(z.object({ id: z.string() })) })
    .parse(discovery.structuredContent);
  expect(items).toHaveLength(1);
  const namespace = items[0]!.id;

  // One lost answer in a batch leaves the whole call unknown: the read's answer is not returned
  // as if the call had completed, and the same key reads the receipt without sending again.
  const batch = {
    calls: [
      { path: `${namespace}.ping`, input: {} },
      { path: `${namespace}.write_without_reply`, input: {} },
    ],
    operationKey: "lost-in-a-batch",
  };
  const fenceBefore = await vi.waitFor(
    async () => {
      const fence = host.runtime.computerApps.mcpServerFence(device.runnerId);
      expect(fence, device.logs()).toBeDefined();
      const path = batch.calls[1]!.path;
      const { structuredContent } = await agent.call("discover", { id: path });
      const detail = JSON.stringify(structuredContent);
      expect(structuredContent, detail).toMatchObject({ item: { id: path, kind: "tool" } });
      expect(structuredContent, detail).not.toHaveProperty("item.blocked");
      return fence;
    },
    { timeout: 15_000 },
  );
  const outcome = await agent.call("plugin_call", batch);
  const response = JSON.stringify(outcome.structuredContent, null, 2);
  const evidence =
    outcome.structuredContent?.status === "unknown"
      ? response
      : JSON.stringify(
          {
            response: outcome.structuredContent,
            writes: await writes(),
            fenceBefore,
            fenceAfter: host.runtime.computerApps.mcpServerFence(device.runnerId),
            attempts: await db
              .selectFrom("pluginServerAttempts")
              .select(["backend", "connectionId", "terminalEvidenceAt", "contactLostAt"])
              .where("resourceId", "=", pluginId)
              .orderBy("createdAt")
              .execute(),
            runnerLog: device.logs(),
          },
          null,
          2,
        );
  expect(outcome.structuredContent, evidence).toMatchObject({
    status: "unknown",
    next: `No answer came back from call 2 of 2 (${batch.calls[1]!.path}), so it may have taken effect. Check the current state before doing anything else; never repeat it blindly.`,
  });
  expect(JSON.stringify(outcome.structuredContent)).not.toContain("from the real Runner");
  const { operationId } = z.object({ operationId: z.string() }).parse(outcome.structuredContent);
  expect(
    await db
      .selectFrom("agentOperations")
      .select(["id", "state", "effect"])
      .where("connectionId", "=", agent.id)
      .where("operationKey", "=", batch.operationKey)
      .execute(),
  ).toEqual([{ id: operationId, state: "unknown", effect: "write" }]);
  // The execution keeps no result, and says which call of the batch lost its answer.
  expect(await executions()).toMatchObject([
    {
      state: "interrupted",
      result: null,
      reason: expect.stringMatching(
        /^No answer came back from call 2 of 2 \(.*write_without_reply\), so it may have taken effect\.$/u,
      ),
      connectionId: agent.id,
    },
  ]);
  expect((await agent.call("plugin_call", batch)).structuredContent).toEqual(
    outcome.structuredContent,
  );
  expect(await executions()).toHaveLength(1);
  expect(await writes()).toBe(1);

  // A program reads the same lost answer as data and decides for itself: it is not sent again.
  const program = await agent.call("plugin_execute", {
    namespace,
    code: `try { return { value: await ${namespace}.write_without_reply({}) }; } catch (error) { return { caught: { code: error.code, message: error.message, next: error.next } }; }`,
    operationKey: "lost-in-a-program",
  });
  // The program completed with what it caught: the Host's code and next step, as data.
  const caught = z
    .object({
      status: z.literal("completed"),
      result: z.object({
        execution: z.object({
          ok: z.literal(true),
          value: z.object({ caught: z.object({ message: z.string() }) }),
          toolCalls: z.array(z.object({ outcome: z.string() })),
        }),
      }),
    })
    .parse(program.structuredContent).result.execution;
  expect(JSON.parse(caught.value.caught.message)).toMatchObject({
    code: "outcome_unknown",
    retryable: false,
    recovery: { instructions: "Check current state before repeating the write." },
  });
  expect(caught.toolCalls).toMatchObject([{ outcome: "failure" }]);
  expect(await writes()).toBe(2);

  // The plugin's own code calling its server tool reads unknown as data, and that call's own
  // execution settles unknown; the code's caller completes with what the code made of it.
  const relayed = await host.api["plugins.call"]({
    pluginId,
    tool: "relay",
    input: {},
    idempotencyKey: "owner-relay",
  });
  if (!relayed.ok) throw new Error(relayed.error.message);
  const outer = z
    .object({ status: z.literal("completed"), value: z.string() })
    .parse(relayed.data.result);
  const read = z
    .object({ value: z.object({ status: z.string(), reason: z.string() }) })
    .parse(JSON.parse(outer.value)).value;
  expect(read.status).toBe("unknown");
  const rows = await executions();
  // Owner calls are keyed `owner:`: the relay's own completed, and its server write's unknown.
  expect(
    rows
      .filter(({ id }) => id.startsWith("owner:"))
      .map(({ state, result, contactLostAt }) => ({ state, result, lost: contactLostAt !== null }))
      .sort((left, right) => left.state.localeCompare(right.state)),
  ).toEqual([
    { state: "completed", result: expect.anything(), lost: false },
    { state: "interrupted", result: null, lost: true },
  ]);
  expect(rows).toHaveLength(4);
  expect(await writes()).toBe(3);
  // The same owner call reads its receipt: the plugin's code does not run again.
  expect(
    await host.api["plugins.call"]({
      pluginId,
      tool: "relay",
      input: {},
      idempotencyKey: "owner-relay",
    }),
  ).toEqual(relayed);
  expect(await writes()).toBe(3);

  const connectionAttempts = () =>
    db
      .selectFrom("pluginServerAttempts")
      .select(["id", "connectionId", "admittedGrantRevision", "admittedAccessMode"])
      .where("resourceId", "=", pluginId)
      .where("backend", "=", "http-mcp")
      .where("connectionId", "=", agent.id)
      .execute();
  const before = new Set((await connectionAttempts()).map(({ id }) => id));
  const connected = await agent.call("plugin_call", {
    calls: { path: `${namespace}.relay`, input: {} },
    operationKey: "connected-relay",
  });
  expect(connected.structuredContent).toMatchObject({ status: "completed" });
  expect(await writes()).toBe(4);
  expect((await connectionAttempts()).filter(({ id }) => !before.has(id))).toEqual([
    expect.objectContaining({
      connectionId: agent.id,
      admittedGrantRevision: 1,
      admittedAccessMode: "full-access",
    }),
  ]);

  // Put two batches on opposite sides of the write handoff before cutting the same Runner.
  // The first server holds its reply after recording the write. The second batch finishes
  // its read while the test holds its write before opening the transport.
  const secondAgent = await connectAgent(host, { scope: "everything" });
  test.onTestFinished(() => secondAgent.close());
  const resumeWrite = Promise.withResolvers<void>();
  let writeAtDoor = false;
  let readAnswered = false;
  const call = ServerMcp.prototype.call;
  const intercept = vi.spyOn(ServerMcp.prototype, "call").mockImplementation(async function (
    this: ServerMcp,
    input,
  ) {
    const pausedBatch =
      input.server.pluginId === pluginId && input.arguments.pauseBeforeHandoff === true;
    if (pausedBatch && input.name === "write_without_reply") {
      writeAtDoor = true;
      await resumeWrite.promise;
    }
    const answer = await call.call(this, input);
    if (pausedBatch && input.name === "ping") readAnswered = true;
    return answer;
  });
  const heldCall = {
    calls: [batch.calls[0]!, { path: batch.calls[1]!.path, input: { holdReply: true } }],
    operationKey: "runner-lost-after-write",
  };
  const heldReply = agent.call("plugin_call", heldCall);
  void heldReply.catch(() => undefined);
  const beforeWrite = secondAgent.call("plugin_call", {
    calls: batch.calls.map(({ path }) => ({ path, input: { pauseBeforeHandoff: true } })),
    operationKey: "runner-lost-before-write",
  });
  void beforeWrite.catch(() => undefined);
  try {
    await vi.waitFor(
      async () => {
        expect({ readAnswered, writeAtDoor }).toEqual({ readAnswered: true, writeAtDoor: true });
        expect(await writes()).toBe(5);
      },
      { timeout: 15_000 },
    );
    await device.close();
    await vi.waitFor(() =>
      expect(host.runtime.computerApps.mcpServerFence(device.runnerId)).toBeUndefined(),
    );
  } finally {
    resumeWrite.resolve();
    intercept.mockRestore();
  }
  const lost = (await heldReply).structuredContent;
  expect(lost, JSON.stringify(lost, null, 2)).toMatchObject({
    status: "unknown",
    next: expect.stringContaining(`No answer came back from call 2 of 2 (${batch.calls[1]!.path})`),
  });
  expect(
    await db
      .selectFrom("agentOperations")
      .select(["state", "effect"])
      .where("connectionId", "=", agent.id)
      .where("operationKey", "=", "runner-lost-after-write")
      .executeTakeFirstOrThrow(),
  ).toEqual({ state: "unknown", effect: "write" });

  const offline = (await beforeWrite).structuredContent;
  expect(offline, JSON.stringify(offline, null, 2)).toMatchObject({
    status: "completed",
    next: "1 of 2 calls succeeded. Each failed entry has its error.",
    result: {
      execution: {
        value: [
          { ok: true },
          {
            path: batch.calls[1]!.path,
            ok: false,
            error: { message: expect.stringMatching(/offline/i) },
          },
        ],
      },
    },
  });
  const replacement = await startRunner(test, host, join(work, "first"), "Plugin parts Runner");
  expect(replacement.runnerId).toBe(device.runnerId);
  await vi.waitFor(
    async () => {
      expect(
        await host.api["plugins.call"]({
          pluginId,
          tool: "ping",
          input: {},
          idempotencyKey: randomUUID(),
        }),
      ).toMatchObject({ ok: true });
    },
    { timeout: 15_000 },
  );
  expect((await agent.call("plugin_call", heldCall)).structuredContent).toEqual(lost);
  expect(await writes()).toBe(5);
}, 240_000);
