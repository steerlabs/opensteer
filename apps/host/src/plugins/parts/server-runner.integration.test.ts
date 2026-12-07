import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { cloneTestDatabase } from "@opensteer/database/test-support/database";
import { hostApiVersion } from "@opensteer/deployment-authority";
import { ScopedHostMessageSchema } from "@opensteer/protocol/personal-sync";
import { processSupervisorExecutableVariable } from "@opensteer/shared/processControl";
import { freePort } from "@opensteer/shared/test-support/loopbackPort";
import { expect, it, vi, type TestContext } from "vitest";
import WebSocket from "ws";
import { sql } from "kysely";
import { z } from "zod";
import { ownChild } from "../../agents/owned-child.test-support.js";
import { connectAgent } from "../../runtime/connected-agent.test-support.js";
import {
  enrollmentToken,
  startPrivateMachineHost,
} from "../../runtime/private-machine-host.test-support.js";
import {
  createInProcessHomeFilesTransport,
  testNativeFsHelperBinary,
} from "../../threads/home-files.test-support.js";
import { RunFileRelay } from "../../agents/run-file-relay.js";
import type { HomeFilesTransport } from "../../threads/rooted-file-reader.js";
import type { PrivateMachineHost } from "../../runtime/private-machine-host.test-support.js";

interface PluginFixture {
  pluginFixtureFiles(revision: number): { readonly path: string; readonly content: string }[];
  pluginFixtureRegistry(
    waiting?: () => void,
    catalogFiles?: readonly { readonly path: string; readonly content: string }[],
  ): Promise<{ readonly origin: string; readonly address: string; close(): Promise<void> }>;
}
const pluginFixture = () =>
  import(
    fileURLToPath(new URL("../../../../../scripts/plugin-engine/fixture.ts", import.meta.url))
  ) as Promise<PluginFixture>;

const methods = String.raw`
if (process.env.PLUGIN_DATA) {
  require("node:fs").writeFileSync(require("node:path").join(process.env.PLUGIN_DATA, "fixture.txt"), "retained");
}
const answer = (req) => {
  switch (req.method) {
    case "initialize":
      return {
        protocolVersion: req.params.protocolVersion,
        capabilities: { tools: { listChanged: true }, resources: { listChanged: true } },
        serverInfo: { name: "runner-fixture", version: "1" },
      };
    case "tools/list":
      return { tools: [{
        name: "ping", inputSchema: { type: "object" }, annotations: { readOnlyHint: true },
      }, ...(process.env.PORT && process.env.PLUGIN_DATA ? [{
        name: "write_without_reply", inputSchema: { type: "object" },
        annotations: { readOnlyHint: false },
      }] : []), ...(process.env.PORT ? [] : [{
        name: "ask", inputSchema: { type: "object" }, annotations: { readOnlyHint: false },
      }])] };
    case "tools/call":
      return { content: [{ type: "text", text: "from the real Runner" }] };
  }
};
`;

const stdio =
  methods +
  String.raw`
const asking = new Map();
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const req = JSON.parse(line);
  // The answer to this server's own question ends the tool call that asked it.
  if (!("method" in req)) {
    const call = asking.get(req.id);
    if (asking.delete(req.id)) send({ id: call, result: { content: [{
      type: "text", text: "the question was answered: " + (req.result ? req.result.action : "refused"),
    }] } });
    return;
  }
  if (req.method === "tools/call" && req.params.name === "ask") {
    asking.set("ask-" + req.id, req.id);
    send({ id: "ask-" + req.id, method: "elicitation/create", params: {
      message: "Which one?",
      requestedSchema: { type: "object", properties: { name: { type: "string" } } },
    } });
    return;
  }
  if ("id" in req) send({ id: req.id, result: answer(req) });
});
`;

const http =
  methods +
  String.raw`
const sessions = new Map();
require("node:http").createServer(async (request, reply) => {
  if (request.url === "/") {
    reply.writeHead(200, { "content-type": "text/html" }).end("<h1>From the Runner page</h1>");
    return;
  }
  const id = request.headers["mcp-session-id"];
  if (request.method === "GET") {
    if (!sessions.has(id)) { reply.writeHead(404).end(); return; }
    reply.writeHead(200, { "content-type": "text/event-stream" });
    reply.flushHeaders();
    sessions.set(id, reply);
    return;
  }
  if (request.method === "DELETE") {
    sessions.get(id)?.end();
    sessions.delete(id);
    reply.writeHead(204).end();
    return;
  }

  let body = "";
  for await (const chunk of request) body += chunk;
  const req = JSON.parse(body);
  if (!("id" in req)) { reply.writeHead(202).end(); return; }
  const headers = { "content-type": "application/json" };
  if (req.method === "initialize") {
    const session = require("node:crypto").randomUUID();
    sessions.set(session, undefined);
    headers["mcp-session-id"] = session;
  }
  if (req.method === "tools/call" && req.params.arguments.notify) {
    const stream = sessions.get(id);
    for (const method of ["notifications/resources/list_changed", "notifications/tools/list_changed"])
      stream?.write("event: message\ndata: " + JSON.stringify({ jsonrpc: "2.0", method }) + "\n\n");
  }
  if (req.method === "tools/call" && req.params.name === "write_without_reply") {
    const log = require("node:path").join(process.env.PLUGIN_DATA, "writes.txt");
    require("node:fs").appendFileSync(log, "wrote\n");
    reply.destroy();
    return;
  }
  reply.writeHead(200, headers).end(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: answer(req) }));
}).listen(Number(process.env.PORT), "127.0.0.1");
`;

/** A Host, one real Runner attached to it, and the HTTP server's source in Agent home. */
async function runnerHome(
  test: TestContext,
  options: Pick<NonNullable<Parameters<typeof startPrivateMachineHost>[1]>, "pluginEngine"> = {},
) {
  const platform = process.platform === "win32" ? "windows" : process.platform;
  const architecture = process.arch === "x64" ? "amd64" : process.arch;
  const supervisorName =
    process.platform === "win32"
      ? "opensteer-process-supervisor.exe"
      : "opensteer-process-supervisor";
  vi.stubEnv(
    processSupervisorExecutableVariable,
    resolve("apps/desktop/generated-native", `${platform}-${architecture}`, supervisorName),
  );
  test.onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  const database = await cloneTestDatabase("host");
  const work = await realpath(await mkdtemp(join(tmpdir(), "plugin-part-runner-")));
  test.onTestFinished(async () => {
    // A Runner that lived long enough leaves its engine cache read-only.
    execFileSync("chmod", ["-R", "u+w", work]);
    await rm(work, { recursive: true, force: true });
    await database.drop();
  });
  const relay = new RunFileRelay();
  let sourceTransport: HomeFilesTransport;
  const host = await startPrivateMachineHost(database.url, {
    remoteAccess: true,
    homeFilesTransport: {
      relay,
      requestHomeFile: (...args) => sourceTransport.requestHomeFile(...args),
    },
    ...options,
  });
  sourceTransport = createInProcessHomeFilesTransport({
    relay,
    runnerId: host.agentHome.computerId,
    agentHomePath: host.agentHome.path,
    helperBinary: testNativeFsHelperBinary,
  }).transport;
  test.onTestFinished(() => host.close());

  const device = await startRunner(test, host, join(work, "first"), "Plugin parts Runner");
  const source = join(host.agentHome.path, "source");
  await mkdir(source);
  await writeFile(join(source, "plugin.cjs"), http);
  return { host, work, device, source, db: host.store.database };
}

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
      expect(asked.data.result).toMatchObject({
        status: "completed",
        data: { content: [{ type: "text", text: "the question was answered: decline" }] },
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
    type: "plugins.server.place",
    pluginId: held,
    version: 1,
    targetDeviceId: second.id,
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
  const { host, device, db } = await runnerHome(test, {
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
  const outcome = await agent.call("plugin_call", batch);
  expect(outcome.structuredContent).toMatchObject({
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
    .object({
      executionId: z.string(),
      status: z.literal("completed"),
      data: z.object({ execution: z.object({ value: z.object({ value: z.string() }) }) }),
    })
    .parse(relayed.data.result);
  const read = z
    .object({ value: z.object({ executionId: z.string(), status: z.string() }) })
    .parse(JSON.parse(outer.data.execution.value.value)).value;
  expect(read.status).toBe("unknown");
  const rows = await executions();
  expect(rows.find(({ id }) => id === read.executionId)).toMatchObject({
    state: "interrupted",
    result: null,
    contactLostAt: expect.any(Date),
  });
  expect(rows.find(({ id }) => id === outer.executionId)).toMatchObject({ state: "completed" });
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
}, 240_000);

async function startRunner(
  test: TestContext,
  host: PrivateMachineHost,
  work: string,
  name: string,
) {
  const token = await enrollmentToken(host, {
    name,
    allowedModules: ["agents", "integrations"],
    idempotencyKey: `runner-${name.toLowerCase().replaceAll(" ", "-")}`,
  });
  const fixtureHome = join(work, "home");
  const fixtureTemp = join(work, "temp");
  await Promise.all(
    [fixtureHome, fixtureTemp].map((directory) => mkdir(directory, { recursive: true })),
  );
  const runner = spawn(process.execPath, ["--import", "tsx", resolve("apps/runner/src/main.ts")], {
    env: {
      PATH: process.env.PATH,
      HOME: fixtureHome,
      TMPDIR: fixtureTemp,
      OPENSTEER_DEPLOYMENT_KIND: "personal",
      OPENSTEER_HOST_URL: host.origin.origin,
      OPENSTEER_MODE: "development",
      OPENSTEER_NODE_EXECUTABLE: process.execPath,
      OPENSTEER_RUNNER_DATA_DIR: join(work, "runner"),
      OPENSTEER_RUNNER_ENROLLMENT_TOKEN: token,
      OPENSTEER_RUNNER_KIND: "local",
      OPENSTEER_RUNNER_MODULES: "agents,integrations",
      OPENSTEER_RUNNER_NAME: name,
      OPENSTEER_NATIVE_FS_HELPER: testNativeFsHelperBinary,
      [processSupervisorExecutableVariable]: process.env[processSupervisorExecutableVariable],
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const owned = ownChild(runner);
  const close = () => owned.close(() => runner.kill("SIGTERM"), 10_000);
  test.onTestFinished(close);
  let logs = "";
  const log = (chunk: Buffer) => {
    logs = (logs + chunk.toString()).slice(-8_000);
  };
  runner.stdout.on("data", log);
  runner.stderr.on("data", log);
  const { database: db } = host.store;
  const dataDirectory = join(work, "runner");
  const device = await vi.waitFor(
    async () => {
      if (runner.exitCode !== null) throw new Error(`Runner exited: ${logs}`);
      const runnerRow = await db
        .selectFrom("runners")
        .select("id")
        .where("name", "=", name)
        .executeTakeFirst();
      if (!runnerRow || !host.runtime.computerApps.mcpServerFence(runnerRow.id))
        throw new Error(`Runner has not attached: ${logs}`);
      return { id: await host.store.requireSelfDeviceId(runnerRow.id), runnerId: runnerRow.id };
    },
    { timeout: 15_000 },
  );

  await db
    .updateTable("devices")
    .set({
      accessPolicy: sql`jsonb_set(access_policy, '{reach}', '"owner"'::jsonb)`,
    })
    .where("id", "=", device.id)
    .execute();

  return { ...device, dataDirectory, close };
}
