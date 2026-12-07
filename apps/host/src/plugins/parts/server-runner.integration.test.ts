import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { cloneTestDatabase } from "@opensteer/database/test-support/database";
import { hostApiVersion } from "@opensteer/deployment-authority";
import { ScopedHostMessageSchema } from "@opensteer/protocol/personal-sync";
import { freePort } from "@opensteer/shared/test-support/loopbackPort";
import { expect, it, vi } from "vitest";
import WebSocket from "ws";
import { sql } from "kysely";
import { z } from "zod";
import { ownChild } from "../../agents/owned-child.test-support.js";
import { connectAgent } from "../../runtime/connected-agent.test-support.js";
import {
  enrollmentToken,
  startPrivateMachineHost,
} from "../../runtime/private-machine-host.test-support.js";
import { testNativeFsHelperBinary } from "../../threads/home-files.test-support.js";

const methods = String.raw`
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
      }] };
    case "tools/call":
      return { content: [{ type: "text", text: "from the real Runner" }] };
  }
};
`;

const stdio =
  methods +
  String.raw`
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const req = JSON.parse(line);
  if ("id" in req) process.stdout.write(JSON.stringify({
    jsonrpc: "2.0", id: req.id, result: answer(req),
  }) + "\n");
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
  reply.writeHead(200, headers).end(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: answer(req) }));
}).listen(Number(process.env.PORT), "127.0.0.1");
`;

it("publishes, calls and disconnects start, launch and attach servers on one real Runner", async (test) => {
  const database = await cloneTestDatabase("host");
  const work = await mkdtemp(join(tmpdir(), "plugin-part-runner-"));
  test.onTestFinished(async () => {
    await rm(work, { recursive: true, force: true });
    await database.drop();
  });
  const host = await startPrivateMachineHost(database.url, { remoteAccess: true });
  test.onTestFinished(() => host.close());

  const name = "Plugin parts Runner";
  const token = await enrollmentToken(host, {
    name,
    allowedModules: ["agents", "integrations"],
    idempotencyKey: "server-part-runner",
  });
  const fixtureHome = join(work, "home");
  const fixtureTemp = join(work, "temp");
  const source = join(work, "source");
  await Promise.all([fixtureHome, fixtureTemp, source].map((directory) => mkdir(directory)));
  await writeFile(join(source, "plugin.cjs"), http);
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
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const owned = ownChild(runner);
  test.onTestFinished(() => owned.close(() => runner.kill("SIGTERM"), 10_000));
  let logs = "";
  const log = (chunk: Buffer) => {
    logs = (logs + chunk.toString()).slice(-8_000);
  };
  runner.stdout.on("data", log);
  runner.stderr.on("data", log);
  const { database: db } = host.store;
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
      source,
      sourceOnTarget: true,
      start: "node plugin.cjs",
      page: true,
      mcpPath: "/mcp",
    },
    launch: { kind: "launch", launch: { command: "node", args: ["-e", stdio] } },
    attach: { kind: "attach", url: `${attachOrigin}/mcp` },
  } as const;
  const ids: string[] = [];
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
    if (kind === "start") {
      const page = await host.api["plugins.page.view"]({ pluginId, theme: "dark" });
      if (!page.ok) throw new Error(page.error.message);
      const response = await fetch(new URL(page.data.entryUrl ?? page.data.path, host.origin), {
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
}, 120_000);
