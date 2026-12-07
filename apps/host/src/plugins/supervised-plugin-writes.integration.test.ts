import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { callPluginTool } from "@opensteer/client/plugins";
import { RequestIdSchema, type AgentGrant } from "@opensteer/core";
import { AgentConnectionStore, beginAgentSession } from "@opensteer/database";
import { cloneTestDatabase } from "@opensteer/database/test-support/database";
import { personalWebBuildId } from "@opensteer/protocol";
import { appBridgeRequestHeader, appBridgeTokenHeader } from "@opensteer/shared/appSdk";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { sql } from "kysely";
import { writeWebDistributionManifest } from "../../../../scripts/write-web-distribution-manifest.mjs";
import { RunFileRelay } from "../agents/run-file-relay.js";
import { integrationGateway } from "../computer-apps/computer-apps.test-support.js";
import { connectAgent } from "../runtime/connected-agent.test-support.js";
import {
  connectCallerMachine,
  dispatchCallerRun,
  startPrivateMachineHost,
  waitForCondition,
} from "../runtime/private-machine-host.test-support.js";
import { testRpcData } from "../server/test-host-api-request.js";
import { publishSandbox } from "./plugin-publish.test-support.js";
import {
  createInProcessHomeFilesTransport,
  testNativeFsHelperBinary,
} from "../threads/home-files.test-support.js";
import type { HomeFilesTransport } from "../threads/rooted-file-reader.js";

/** The plugin engine's fixture npm registry and files, which live outside this package's source. */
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
const executionReceipt = z.object({ executionId: z.string() });

/**
 * A supervised connected agent and a plugin the person installed: its write tool is offered and
 * asked about, as every write of a supervised connection is, never withheld.
 */
integration("an installed plugin's write under a supervised connection", () => {
  const close: (() => Promise<unknown>)[] = [];
  let host: Awaited<ReturnType<typeof startPrivateMachineHost>>;
  let machine: Awaited<ReturnType<typeof connectCallerMachine>>;
  let pluginId: string;
  let tickerFiles: readonly { path: string; content: string }[];
  beforeAll(async () => {
    const database = await cloneTestDatabase("host");
    close.unshift(async () => database.drop?.());
    const stock = await mkdtemp(join(tmpdir(), "opensteer-plugin-owner-ui-"));
    close.unshift(() => rm(stock, { recursive: true, force: true }));
    await writeFile(join(stock, "index.html"), "<!doctype html><title>Standard Opensteer</title>");
    await writeFile(
      join(stock, "stock.js"),
      `globalThis.build=${JSON.stringify(personalWebBuildId)}`,
    );
    await writeWebDistributionManifest({
      buildId: personalWebBuildId,
      directory: stock,
      hostVersion: "1.0.0",
    });
    const { pluginFixtureFiles, pluginFixtureRegistry } = await pluginFixture();
    const registry = await pluginFixtureRegistry(undefined, pluginFixtureFiles(1));
    close.unshift(() => registry.close());
    const relay = new RunFileRelay();
    let homeFiles: HomeFilesTransport;
    host = await startPrivateMachineHost(database.url, {
      logger: false,
      homeFilesTransport: {
        relay,
        requestHomeFile: (...args) => homeFiles.requestHomeFile(...args),
      },
      webDistribution: {
        directory: stock,
        expectedHostVersion: "1.0.0",
        manifestPath: join(stock, "opensteer-web.json"),
      },
      pluginEngine: {
        npmRegistry: registry.origin,
        catalogUrl: `${registry.origin}/catalog`,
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
    machine = await connectCallerMachine(host, {
      name: "Home computer",
      token: host.hostingRunnerEnrollmentToken,
    });
    close.unshift(() => machine.close());
    // A plugin with one write tool, installed by the person.
    tickerFiles = [
      ...pluginFixtureFiles(1).filter((file) => file.path !== "index.ts"),
      { path: "ui/index.html", content: "<!doctype html><h1>Ticker page</h1>" },
      {
        path: "migrations/0001_ticks.sql",
        content:
          "CREATE TABLE ticks (source TEXT NOT NULL); CREATE TABLE firings (name TEXT NOT NULL);",
      },
      {
        path: "index.ts",
        content: `
import { defineApp, object, string, mutation, query, router, userInterval } from "apps";
const tick = mutation({ input: object({ source: string() }) }, async ({ sql }, { source }) => {
  if (source === "confirmed failure") throw new Error("Ticker rejected the call");
  if (source === "oversize reply") {
    sql.exec("INSERT INTO ticks (source) VALUES (?)", source);
    return "x".repeat(100_000);
  }
  return "ticked " + source;
});
const count = query({ input: object({}) }, async ({ sql }) =>
  sql.exec("SELECT COUNT(*) AS written FROM ticks").one().written);
const fire = mutation({ input: object({ name: string() }) }, async ({ sql }, { name }) => {
  sql.exec("INSERT INTO firings (name) VALUES (?)", name);
  if (name === "disconnect") await new Promise(resolve => setTimeout(resolve, 10000));
  return name;
});
export default defineApp({}, { tools: router({ tick, count, fire }), schedules: {
  personal: userInterval({ hours: 1 }, fire, { name: "personal" }),
  run: userInterval({ hours: 1 }, fire, { name: "run" }),
  supervised: userInterval({ hours: 1 }, fire, { name: "supervised" }),
  disconnect: userInterval({ hours: 1 }, fire, { name: "disconnect" }),
  asking: userInterval({ hours: 1 }, fire, { name: "asking" }),
  disable: userInterval({ hours: 1 }, fire, { name: "disable" }),
  decline: userInterval({ hours: 1 }, fire, { name: "decline" }),
  version: userInterval({ hours: 1 }, fire, { name: "version" }),
} });`,
      },
    ];
    ({ pluginId } = await publishSandbox(host, {
      name: "Ticker",
      folder: "ticker",
      files: tickerFiles,
    }));
  }, 300_000);
  afterAll(async () => {
    for (const step of close) await step().catch(() => undefined);
  }, 120_000);

  const waitingRequests = () =>
    host.store.database
      .selectFrom("requests")
      .select("id")
      .where("status", "=", "pending")
      .execute();
  const ticks = async () =>
    (
      await host.store.database
        .selectFrom("pluginExecutions")
        .select("id")
        .where("state", "=", "completed")
        .where("connectionId", "is not", null)
        .execute()
    ).length;
  const answerRequest = async (requestId: string, decision: "allow" | "deny") =>
    testRpcData(
      host.origin,
      "commands.dispatch",
      {
        type: "request.respond",
        idempotencyKey: randomUUID(),
        requestId,
        expectedRevision: (await host.store.requests.revision(requestId as never))!,
        response: { kind: "form", answers: { decision: [decision] } },
      },
      { headers: host.ownerHeaders },
    );

  const pageView = (theme: "light" | "dark", subjectPluginId = pluginId) =>
    testRpcData(
      host.origin,
      "plugins.page.view",
      { pluginId: subjectPluginId, theme },
      { headers: host.ownerHeaders },
    );
  const loadView = async (view: Awaited<ReturnType<typeof pageView>>, title = "Ticker") => {
    expect(view.title).toBe(title);
    if (!view.entryUrl) throw new Error("Missing the plugin's isolated page URL");
    const entry = new URL(view.entryUrl);
    expect(entry.origin).not.toBe(host.origin.origin);
    const login = await host.runtime.app.inject({
      method: "GET",
      url: entry.pathname + entry.search,
      headers: { host: entry.host },
    });
    expect(login.statusCode).toBe(200);
    const cookie = login.cookies.map(({ name, value }) => `${name}=${value}`).join("; ");
    const page = await host.runtime.app.inject({
      method: "GET",
      url: "/",
      headers: { host: entry.host, cookie, accept: "text/html" },
    });
    expect(page.statusCode).toBe(200);
    expect(page.body).toContain("Ticker page");
    const token = /const rpcToken="([^"]+)"/u.exec(page.body)?.[1];
    expect(token).toBeTruthy();
    return (method: string, params: Record<string, unknown>, idempotencyKey = randomUUID()) =>
      host.runtime.app.inject({
        method: "POST",
        url: "/__opensteer/api/rpc",
        headers: {
          host: entry.host,
          cookie,
          "sec-fetch-site": "same-origin",
          "sec-fetch-dest": "empty",
          [appBridgeRequestHeader]: "1",
          [appBridgeTokenHeader]: token!,
        },
        payload: { method, params, idempotencyKey },
      });
  };

  it("executes an owner's exact-version call through the durable tool path", async () => {
    const input = {
      pluginId,
      version: 1,
      tool: "tick",
      input: { source: "owner" },
      idempotencyKey: randomUUID(),
    };
    const call = () =>
      testRpcData(host.origin, "plugins.call", input, { headers: host.ownerHeaders });
    const result = await call();
    expect(result.version).toBe(1);
    expect(JSON.stringify(result.result)).toContain("ticked owner");
    expect(await call()).toEqual(result);
    const rows = await host.store.database
      .selectFrom("pluginExecutions")
      .selectAll()
      .where("ownerCallDigest", "is not", null)
      .execute();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      state: "completed",
      threadId: null,
      terminalEvidenceAt: expect.any(Date),
    });
  });

  it("calls a page's declared read and durably records its write without a connection", async () => {
    const call = await loadView(await pageView("dark"));
    expect((await call("home.tools.list", {})).json()).toEqual({ ok: true, result: { tools: [] } });
    const database = host.store.database;
    const prior = await database
      .selectFrom("pluginExecutions")
      .select("id")
      .orderBy("id")
      .execute();
    const count = await call("tools.call", { name: "count", input: {} });
    expect(count.statusCode, count.body).toBe(200);
    expect(count.json()).toMatchObject({
      result: { execution: { value: { ok: true, value: 0 } } },
    });
    expect(
      await database.selectFrom("pluginExecutions").select("id").orderBy("id").execute(),
    ).toEqual(prior);

    const key = randomUUID();
    const input = { name: "fire", input: { name: "page write" } };
    const write = await call("tools.call", input, key);
    expect(write.statusCode, write.body).toBe(200);
    const receipt = write.json().result;
    expect(receipt).toMatchObject({ executionId: expect.any(String), status: "completed" });
    expect(JSON.stringify(receipt)).toContain("page write");
    expect((await call("tools.call", input, key)).json().result).toEqual(receipt);
    expect(
      await database
        .selectFrom("pluginExecutions")
        .selectAll()
        .where("id", "=", receipt.executionId)
        .executeTakeFirst(),
    ).toMatchObject({
      ownerCallVersion: 1,
      state: "completed",
      connectionId: null,
      terminalEvidenceAt: expect.any(Date),
    });
    expect((await call("tools.call", { name: "opensteer_command", input: {} })).statusCode).toBe(
      404,
    );
  });

  const setPageConnection = (
    connection: {
      grant: AgentGrant;
      accessMode: "full-access" | "approval-required";
    } | null,
  ) =>
    testRpcData(
      host.origin,
      "commands.dispatch",
      { type: "plugins.connection.set", pluginId, idempotencyKey: randomUUID(), connection },
      { headers: host.ownerHeaders },
    );

  it("reads the Agents directory under the page's live whole-Home Full access connection", async () => {
    const agent = await connectAgent(host, { scope: "everything" });
    close.unshift(() => agent.close());
    try {
      await setPageConnection({ grant: { scope: "everything" }, accessMode: "full-access" });
      const full = await loadView(await pageView("dark"));
      expect((await full("connections.list", {})).json()).toMatchObject({
        ok: true,
        result: {
          connections: expect.arrayContaining([expect.objectContaining({ id: agent.id })]),
        },
      });
      expect((await full("connections.activity", { connectionId: agent.id })).json()).toMatchObject(
        {
          ok: true,
          result: { operations: expect.any(Array), nextBefore: null },
        },
      );
      expect((await full("connections.activity", { connectionId: "missing" })).statusCode).toBe(
        404,
      );
      const database = host.store.database;
      const own = await new AgentConnectionStore(database).pluginBinding(host.ownerId, pluginId, 1);
      expect(
        await database
          .selectFrom("agentOperations")
          .select(["tool", "effect", "state"])
          .where("connectionId", "=", own!.id)
          .where("state", "=", "completed")
          .execute(),
      ).toEqual([
        { tool: "opensteer_state", effect: "read", state: "completed" },
        { tool: "opensteer_state", effect: "read", state: "completed" },
      ]);
    } finally {
      await setPageConnection(null);
    }
  });

  it.each([
    {
      label: "Selected",
      grant: { scope: "selected", tasks: true, resources: [] },
      accessMode: "full-access",
    },
    { label: "Supervised", grant: { scope: "everything" }, accessMode: "approval-required" },
  ] as const)(
    "lets a $label plugin page read only its own connection and activity without asking",
    async ({ grant, accessMode }) => {
      const agent = await connectAgent(host, { scope: "everything" });
      close.unshift(() => agent.close());
      try {
        await setPageConnection({ grant, accessMode });
        const own = await new AgentConnectionStore(host.store.database).pluginBinding(
          host.ownerId,
          pluginId,
          1,
        );
        expect(own).toBeDefined();
        const call = await loadView(await pageView("dark"));
        const prior = await waitingRequests();
        const list = await call("connections.list", {});
        expect(list.statusCode, list.body).toBe(200);
        expect(list.json().result.connections.map(({ id }: { id: string }) => id)).toEqual([
          own!.id,
        ]);
        const activity = await call("connections.activity", { connectionId: own!.id });
        expect(activity.statusCode, activity.body).toBe(200);
        expect(activity.json().result.operations).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ tool: "opensteer_state", effect: "read" }),
          ]),
        );
        const other = await call("connections.activity", { connectionId: agent.id });
        const missing = await call("connections.activity", { connectionId: "missing" });
        expect(other.statusCode).toBe(404);
        expect(other.json()).toEqual(missing.json());
        expect(await waitingRequests()).toEqual(prior);
      } finally {
        await setPageConnection(null);
      }
    },
  );

  it("carries a publisher's connection across sandbox publications and rollback, while Disconnect leaves owner use available", async () => {
    const agent = await connectAgent(host, { scope: "everything" });
    close.unshift(() => agent.close());
    const { pluginFixtureFiles } = await pluginFixture();
    const folder = "sandbox-handover";
    const write = async (revision: number) => {
      for (const { path, content } of [
        ...pluginFixtureFiles(revision).filter(({ path }) => path !== "index.ts"),
        { path: "ui/index.html", content: `<!doctype html><h1>Handover ${revision}</h1>` },
        {
          path: "index.ts",
          content: `import { defineApp, object, query, router } from "apps";
export default defineApp({}, { tools: router({ revision: query({ input: object({}) }, async () => ${revision}) }) });`,
        },
      ]) {
        const file = join(host.agentHome.path, folder, path);
        await mkdir(dirname(file), { recursive: true });
        await writeFile(file, content);
      }
    };
    const command = () => ({
      type: "plugins.publish" as const,
      name: "Sandbox handover",
      idempotencyKey: randomUUID(),
      parts: { sandbox: { path: folder } },
    });
    const owner = { headers: host.ownerHeaders };
    const agentPublish = async (input: Record<string, unknown>) => {
      const reply = await agent.call("opensteer_command", { command: input });
      expect(reply.structuredContent).toMatchObject({
        status: "done",
        result: { type: "plugins.publish" },
      });
      return reply.structuredContent!.result as { pluginId: string; version: number };
    };
    await write(1);
    const first = await agentPublish({
      ...command(),
      connection: { grant: { scope: "everything" }, accessMode: "approval-required" },
    });
    const connections = new AgentConnectionStore(host.store.database);
    const activeBinding = async (version: number) => {
      const binding = await connections.pluginBinding(host.ownerId, first.pluginId, version);
      expect(binding?.id).toEqual(expect.any(String));
      const row = await host.store.database
        .selectFrom("agentConnections")
        .selectAll()
        .where("id", "=", binding!.id)
        .executeTakeFirstOrThrow();
      expect(row).toMatchObject({
        parentConnectionId: agent.id,
        accessMode: "approval-required",
        grant: { scope: "everything" },
        revokedAt: null,
      });
      const view = await testRpcData(
        host.origin,
        "plugins.page.view",
        { pluginId: first.pluginId, theme: "light" },
        owner,
      );
      expect(view.entryUrl).toEqual(expect.any(String));
      const entry = new URL(view.entryUrl!);
      const page = await host.runtime.app.inject({
        method: "GET",
        url: entry.pathname + entry.search,
        headers: { host: entry.host },
      });
      expect(page.statusCode).toBe(200);
      expect(page.body).toContain(`Handover ${version}`);
      const cookie = String(page.headers["set-cookie"]).split(";", 1)[0]!;
      const info = await host.runtime.app.inject({
        method: "GET",
        url: "/__opensteer/api/info",
        headers: { host: entry.host, cookie },
      });
      expect(info.json()).toMatchObject({ connectionAvailable: true, version });
      return row.id;
    };
    const binding1 = await activeBinding(1);
    await write(2);
    expect(await agentPublish({ ...command(), pluginId: first.pluginId })).toMatchObject({
      version: 2,
    });
    const binding2 = await activeBinding(2);
    await write(3);
    expect(
      await testRpcData(
        host.origin,
        "commands.dispatch",
        { ...command(), pluginId: first.pluginId },
        owner,
      ),
    ).toMatchObject({ version: 3 });
    const binding3 = await activeBinding(3);
    await testRpcData(
      host.origin,
      "commands.dispatch",
      {
        type: "plugins.version.activate",
        pluginId: first.pluginId,
        version: 2,
        idempotencyKey: randomUUID(),
      },
      owner,
    );
    const rolled = await activeBinding(2);
    expect(new Set([binding1, binding2, binding3, rolled]).size).toBe(4);

    await connections.revoke(host.ownerId, agent.id);
    expect(await connections.pluginBinding(host.ownerId, first.pluginId, 2)).toBeUndefined();
    const view = await testRpcData(
      host.origin,
      "plugins.page.view",
      { pluginId: first.pluginId, theme: "light" },
      owner,
    );
    expect(view.entryUrl).toEqual(expect.any(String));
    const entry = new URL(view.entryUrl!);
    expect(
      await host.runtime.app.inject({
        method: "GET",
        url: entry.pathname + entry.search,
        headers: { host: entry.host },
      }),
    ).toMatchObject({ statusCode: 200 });
    const result = await testRpcData(
      host.origin,
      "plugins.call",
      {
        pluginId: first.pluginId,
        version: 2,
        tool: "revision",
        input: {},
        idempotencyKey: randomUUID(),
      },
      owner,
    );
    expect(result).toMatchObject({ version: 2, result: { status: "completed" } });
  });

  it("records a handed-off owner call as unknown when the transport loses its answer", async () => {
    const call = {
      pluginId,
      tool: "tick",
      input: { source: "lost owner call" },
      idempotencyKey: randomUUID(),
    };
    const owner = { headers: host.ownerHeaders };
    const service = host.runtime.plugins;
    const send = service.call;
    const fault = vi
      .spyOn(service, "call")
      .mockImplementationOnce((input, context, signal, handoff) =>
        send(input, context, signal, async (engine) => {
          await handoff!(engine);
          throw new Error("Engine transport lost at submission");
        }),
      );
    let result;
    try {
      result = await testRpcData(host.origin, "plugins.call", call, owner);
    } finally {
      fault.mockRestore();
    }
    expect(result.result).toMatchObject({ status: "unknown" });
    const { executionId: id } = executionReceipt.parse(result.result);
    const records = host.runtime.pluginRequests.options.records;
    await expect(records.execution(id)).resolves.toMatchObject({
      connectionId: null,
      engineUnsent: null,
      contactLostAt: expect.any(Date),
    });
    expect(await testRpcData(host.origin, "plugins.call", call, owner)).toEqual(result);

    // Emulate the same durable handoff at a crash, before the Host can record an outcome.
    await host.store.database
      .updateTable("pluginExecutions")
      .set({ state: "running", contactLostAt: null, terminalEvidenceAt: null, reason: null })
      .where("id", "=", id)
      .execute();
    await host.runtime.pluginRequests.recover();
    expect((await testRpcData(host.origin, "plugins.call", call, owner)).result).toMatchObject({
      executionId: id,
      status: "unknown",
    });
  });

  it("retains the answered failure from an owner call", async () => {
    const answered = await testRpcData(
      host.origin,
      "plugins.call",
      {
        pluginId,
        tool: "tick",
        input: { source: "confirmed failure" },
        idempotencyKey: randomUUID(),
      },
      { headers: host.ownerHeaders },
    );
    const { executionId } = executionReceipt.parse(answered.result);
    await expect(
      host.runtime.pluginRequests.options.records.execution(executionId),
    ).resolves.toMatchObject({
      engineUnsent: null,
      terminalEvidenceAt: expect.any(Date),
      contactLostAt: null,
    });
    expect(answered.result).toMatchObject({ status: "failed" });
  });

  it("records an oversized owner reply as unknown after the engine writes", async () => {
    const call = {
      pluginId,
      tool: "tick",
      input: { source: "oversize reply" },
      idempotencyKey: randomUUID(),
    };
    const owner = { headers: host.ownerHeaders };
    const unknown = await testRpcData(host.origin, "plugins.call", call, owner);
    expect(unknown.result).toMatchObject({ status: "unknown" });
    const { executionId } = executionReceipt.parse(unknown.result);
    await expect(
      host.runtime.pluginRequests.options.records.execution(executionId),
    ).resolves.toMatchObject({
      engineUnsent: null,
      contactLostAt: expect.any(Date),
      terminalEvidenceAt: expect.any(Date),
    });
    expect(await testRpcData(host.origin, "plugins.call", call, owner)).toEqual(unknown);
    const prior = await host.store.database
      .selectFrom("pluginExecutions")
      .select("id")
      .orderBy("id")
      .execute();
    const count = await testRpcData(
      host.origin,
      "plugins.call",
      { pluginId, tool: "count", input: {}, idempotencyKey: randomUUID() },
      owner,
    );
    expect(count.result).toMatchObject({
      execution: { value: { ok: true, value: 1 } },
    });
    expect(count.result).not.toHaveProperty("executionId");
    expect(
      await host.store.database.selectFrom("pluginExecutions").select("id").orderBy("id").execute(),
    ).toEqual(prior);
  });

  it("offers it, asks the person once, runs it once when allowed and not at all when refused", async () => {
    const agent = await connectAgent(host, { scope: "everything" }, "approval-required");
    close.unshift(() => agent.close());
    const root = (await agent.call("discover", { query: "Ticker" })).structuredContent as {
      items: { id: string; name: string; access?: string }[];
    };
    const item = root.items.find(({ name }) => name === "Ticker");
    expect(item, JSON.stringify(root)).toMatchObject({ access: "read-write" });
    const detail = JSON.stringify(await agent.call("discover", { id: item!.id }));
    expect(detail).toContain("tick");
    expect(detail).not.toContain("runs read-only");
    const tick = (operationKey: string) =>
      agent.call("plugin_call", {
        calls: { path: `${item!.id}.tick`, input: { source: "agent" } },
        operationKey,
      });
    // The Host holds the call while the person is asked: exactly one Request waits and nothing
    // has run; the person's answer settles the same call.
    const asked = async (operationKey: string) => {
      const call = tick(operationKey);
      await waitForCondition(async () => (await waitingRequests()).length > 0);
      const [request, ...more] = await waitingRequests();
      expect(more).toEqual([]);
      return { call, requestId: request!.id };
    };
    const before = await ticks();
    const allowed = await asked("supervised-tick");
    expect(await ticks()).toBe(before);
    await answerRequest(allowed.requestId, "allow");
    expect(JSON.stringify(await allowed.call)).toContain("ticked agent");
    expect(await ticks()).toBe(before + 1);

    const refused = await asked("supervised-tick-refused");
    await answerRequest(refused.requestId, "deny");
    expect(JSON.stringify(await refused.call)).toContain("The person did not allow it.");
    expect(await ticks()).toBe(before + 1);
    expect(await waitingRequests()).toEqual([]);
  });

  it("refuses the write to a connection whose grant reads the plugin only, asking nobody", async () => {
    const plugin = (
      (await testRpcData(
        host.origin,
        "plugins.installed.list",
        {},
        {
          headers: host.ownerHeaders,
        },
      )) as { plugins: { id: string; name: string }[] }
    ).plugins.find(({ name }) => name === "Ticker");
    if (!plugin) throw new Error("The plugin is not installed");
    const agent = await connectAgent(
      host,
      {
        scope: "selected",
        tasks: false,
        resources: [
          { kind: "plugin", target: { kind: "installed", pluginId: plugin.id }, access: "read" },
        ],
      },
      "approval-required",
    );
    close.unshift(() => agent.close());
    const root = (await agent.call("discover", { query: "Ticker" })).structuredContent as {
      items: { id: string; name: string }[];
    };
    const item = root.items.find(({ name }) => name === "Ticker");
    const before = await ticks();
    const refused = await agent.call("plugin_call", {
      calls: { path: `${item!.id}.tick`, input: { source: "read grant" } },
      operationKey: "read-grant-tick",
    });
    expect(refused.structuredContent).toMatchObject({
      error: { code: "not_found", message: "That item is unavailable." },
    });
    expect(await waitingRequests()).toEqual([]);
    expect(await ticks()).toBe(before);
  });

  it("serves the owner's page and tool while the page calls under its own binding", async () => {
    const owner = { headers: host.ownerHeaders };
    await testRpcData(
      host.origin,
      "commands.dispatch",
      {
        type: "plugins.connection.set",
        pluginId,
        idempotencyKey: randomUUID(),
        connection: {
          grant: {
            scope: "selected",
            tasks: false,
            resources: [
              { kind: "plugin", target: { kind: "installed", pluginId }, access: "read" },
            ],
          },
          accessMode: "approval-required",
        },
      },
      owner,
    );
    expect(await (await fetch(host.origin)).text()).toContain("Standard Opensteer");
    const callDarkPage = await loadView(await pageView("dark"));
    const ownerCall = await callPluginTool(
      { rpc: host.api },
      { pluginId, tool: "tick", input: { source: "owner UI" }, idempotencyKey: randomUUID() },
    );
    expect(JSON.stringify(ownerCall.result)).toContain("ticked owner UI");

    const custom = join(host.agentHome.path, "custom-plugin-owner-ui");
    await mkdir(custom, { recursive: true });
    await writeFile(
      join(custom, "index.html"),
      '<!doctype html><title>Custom Opensteer</title><iframe></iframe><script src="/owner.js"></script>',
    );
    const customCall = {
      pluginId,
      tool: "tick",
      input: { source: "custom UI" },
      idempotencyKey: randomUUID(),
    };
    await writeFile(
      join(custom, "owner.js"),
      `(async () => {
      const read = ${JSON.stringify({ pluginId, theme: "light" })};
      const response = await fetch("/v1/rpc/plugins.page.view?input=" + encodeURIComponent(JSON.stringify(read)));
      const view = (await response.json()).data;
      document.querySelector("iframe").src = view.entryUrl;
      const call = await fetch("/v1/rpc/plugins.call", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(${JSON.stringify(customCall)})
      });
      return { view, call: (await call.json()).data };
    })()`,
    );
    await testRpcData(
      host.origin,
      "commands.dispatch",
      {
        type: "ui.publish",
        platform: "web",
        path: "custom-plugin-owner-ui",
        idempotencyKey: randomUUID(),
      },
      owner,
    );
    const customIndex = await (await fetch(host.origin)).text();
    expect(customIndex).toContain("Custom Opensteer");
    expect(customIndex).toContain('<script src="/owner.js">');
    const frame = { src: "" };
    const customSource = await (await fetch(new URL("/owner.js", host.origin))).text();
    const customView = await (runInNewContext(customSource, {
      document: { querySelector: () => frame },
      fetch: (path: string, options?: RequestInit) =>
        fetch(new URL(path, host.origin), {
          ...options,
          headers: { ...Object.fromEntries(new Headers(options?.headers)), ...owner.headers },
        }),
    }) as Promise<{ view: Awaited<ReturnType<typeof pageView>>; call: typeof ownerCall }>);
    expect(frame.src).toBe(customView.view.entryUrl);
    expect(JSON.stringify(customView.call.result)).toContain("ticked custom UI");
    const callLightPage = await loadView(customView.view);
    const discovery = (
      await callDarkPage("home.tools.call", {
        name: "discover",
        input: { query: "Ticker" },
      })
    ).json();
    const item = discovery.result.structuredContent.items.find(
      ({ name }: { name: string }) => name === "Ticker",
    );
    expect(item).toMatchObject({ access: "read-only" });
    const tick = (call: typeof callDarkPage, id: string, source = "plugin page") =>
      call("home.tools.call", {
        name: "plugin_call",
        input: { calls: { path: `${id}.tick`, input: { source } } },
      });
    const known = (await tick(callDarkPage, item.id)).json().result.structuredContent;
    const absent = (await tick(callLightPage, "plugin_that_does_not_exist")).json().result
      .structuredContent;
    expect(known).toMatchObject({
      error: { code: "not_found", message: "That item is unavailable." },
    });
    expect(absent.error).toEqual(known.error);
    expect(await waitingRequests()).toEqual([]);

    const { pluginFixtureFiles } = await pluginFixture();
    const sandbox = "ticker-controller";
    for (const { path, content } of [
      ...pluginFixtureFiles(1),
      { path: "ui/index.html", content: "<!doctype html><h1>Ticker page</h1>" },
    ]) {
      const file = join(host.agentHome.path, sandbox, path);
      await mkdir(dirname(file), { recursive: true });
      await writeFile(file, content);
    }
    const published = await testRpcData(
      host.origin,
      "commands.dispatch",
      {
        type: "plugins.publish",
        idempotencyKey: randomUUID(),
        name: "Ticker controller",
        parts: { sandbox: { path: sandbox } },
        connection: { grant: { scope: "everything" }, accessMode: "approval-required" },
      },
      owner,
    );
    if (published.type !== "plugins.publish") throw new Error("Missing the publication receipt");
    const controllerId = published.pluginId;
    const callControllerPage = await loadView(
      await pageView("light", controllerId),
      "Ticker controller",
    );
    const waiting = tick(callControllerPage, item.id);
    await waitForCondition(async () => (await waitingRequests()).length === 1);
    const [request] = await waitingRequests();
    await answerRequest(request!.id, "allow");
    expect((await waiting).body).toContain("ticked plugin page");

    const waitingWrites = Array.from({ length: 8 }, (_, index) =>
      tick(callControllerPage, item.id, `waiting write ${index}`),
    );
    try {
      await vi.waitFor(
        async () => {
          expect(await waitingRequests()).toHaveLength(waitingWrites.length);
        },
        { timeout: 15_000 },
      );
      const read = await callControllerPage("home.tools.call", {
        name: "opensteer_task_list",
        input: {},
      });
      expect(read.statusCode, read.body).toBe(200);
      expect(read.json().result.structuredContent).toMatchObject({ tasks: expect.any(Array) });
      expect(await waitingRequests()).toHaveLength(waitingWrites.length);
    } finally {
      for (const { id } of await waitingRequests()) await answerRequest(id, "deny");
      await Promise.all(waitingWrites);
    }

    const proposed = await callControllerPage("home.tools.call", {
      name: "opensteer_command",
      input: {
        command: {
          type: "tab.open",
          idempotencyKey: randomUUID(),
          target: { kind: "page", url: "https://example.test/", guest: true },
        },
      },
    });
    expect(proposed.json().result.structuredContent).toMatchObject({
      status: "pending",
      requestId: expect.any(String),
    });

    await testRpcData(
      host.origin,
      "commands.dispatch",
      { type: "ui.activate", platform: "web", buildId: null, idempotencyKey: randomUUID() },
      owner,
    );
    expect(await (await fetch(host.origin)).text()).toContain("Standard Opensteer");
    expect((await tick(callLightPage, item.id)).json().result.structuredContent.error).toEqual(
      known.error,
    );
  });
  it("records a person’s schedule and admits its firing at Full access", async () => {
    const database = host.store.database;
    const config = {
      type: "plugins.schedule.configure" as const,
      pluginId,
      schedule: "personal",
      enabled: true,
      idempotencyKey: randomUUID(),
    };
    await testRpcData(host.origin, "commands.dispatch", config, { headers: host.ownerHeaders });
    expect(
      await database
        .selectFrom("pluginScheduleAuthority")
        .selectAll()
        .where("pluginId", "=", pluginId)
        .where("scheduleName", "=", config.schedule)
        .executeTakeFirst(),
    ).toMatchObject({
      enablerConnectionId: null,
      admittedGrantRevision: null,
      modeCeiling: "full-access",
    });
    const due = await sql`update plugin_engine.plugin_engine_schedules
      set next_at = (now() at time zone 'UTC') - interval '1 second'
      where app = ${pluginId} and name = 'personal'`.execute(database);
    expect(due.numAffectedRows).toBe(1n);
    await vi.waitFor(
      async () => {
        const attempts = await database
          .selectFrom("pluginExecutions")
          .select(["state", "reason"])
          .where("scheduledRunId", "is not", null)
          .execute();
        const engine =
          await sql`select status, failure from plugin_engine.plugin_engine_scheduled_runs
        where app = ${pluginId} and name = 'personal'`.execute(database);
        expect(attempts, JSON.stringify(engine.rows)).toEqual([
          expect.objectContaining({ state: "completed" }),
        ]);
      },
      { timeout: 15_000 },
    );
    const attempt = await database
      .selectFrom("pluginExecutions")
      .selectAll()
      .where("scheduledRunId", "is not", null)
      .where("state", "=", "completed")
      .executeTakeFirstOrThrow();
    expect(attempt).toMatchObject({
      admittedAccessMode: "full-access",
      handoff: true,
      requestId: null,
      terminalEvidenceAt: expect.any(Date),
      contactLostAt: null,
    });
  });

  it("records the enabling Run and its Full access ceiling", async () => {
    const run = await dispatchCallerRun(host, machine, {
      key: "schedule-run",
      title: "Enable schedule",
    });
    close.unshift(() => run.complete());
    const gateway = await integrationGateway(run.integrationTools);
    close.unshift(() => gateway.close());
    const result = await gateway.call("opensteer_command", {
      command: {
        type: "plugins.schedule.configure",
        pluginId,
        schedule: "run",
        enabled: true,
        idempotencyKey: randomUUID(),
      },
    });
    expect(result).toMatchObject({ status: "done" });
    expect(
      await host.store.database
        .selectFrom("pluginScheduleAuthority")
        .selectAll()
        .where("pluginId", "=", pluginId)
        .where("scheduleName", "=", "run")
        .executeTakeFirst(),
    ).toMatchObject({
      enablerThreadId: run.threadId,
      enablerConnectionId: null,
      modeCeiling: "full-access",
    });
  });

  it("asks through a Request and resumes the same Supervised firing", async () => {
    const database = host.store.database;
    const agent = await connectAgent(host, { scope: "everything" }, "approval-required");
    close.unshift(() => agent.close());
    const config = {
      type: "plugins.schedule.configure",
      pluginId,
      schedule: "supervised",
      enabled: true,
      idempotencyKey: randomUUID(),
    };
    const proposed = await agent.call("opensteer_command", { command: config });
    const commandRequest = z
      .object({ status: z.literal("pending"), requestId: z.string() })
      .parse(proposed.structuredContent);
    expect(
      await testRpcData(
        host.origin,
        "commands.dispatch",
        {
          type: "request.command.approve",
          idempotencyKey: randomUUID(),
          requestId: RequestIdSchema.parse(commandRequest.requestId),
          expectedRevision: (await host.store.requests.revision(
            commandRequest.requestId as never,
          ))!,
        },
        { headers: host.ownerHeaders },
      ),
    ).toMatchObject({ outcome: { status: "done" } });
    expect(
      await database
        .selectFrom("pluginScheduleAuthority")
        .selectAll()
        .where("pluginId", "=", pluginId)
        .where("scheduleName", "=", config.schedule)
        .executeTakeFirst(),
    ).toMatchObject({
      enablerConnectionId: agent.id,
      modeCeiling: "approval-required",
      admittedGrantRevision: expect.any(Number),
    });
    await sql`update plugin_engine.plugin_engine_schedules
      set next_at = (now() at time zone 'UTC') - interval '1 second'
      where app = ${pluginId} and name = 'supervised'`.execute(database);
    const firing = () =>
      database
        .selectFrom("pluginExecutions")
        .selectAll()
        .where("connectionId", "=", agent.id)
        .where("scheduledRunId", "is not", null)
        .executeTakeFirst();
    const expectFiring = (state: "waiting" | "completed") =>
      vi.waitFor(
        async () => {
          const engine =
            await sql`select status, failure from plugin_engine.plugin_engine_scheduled_runs
        where app = ${pluginId} and name = 'supervised'`.execute(database);
          expect((await firing())?.state, JSON.stringify(engine.rows)).toBe(state);
        },
        { timeout: 15_000 },
      );
    await expectFiring("waiting");
    const held = (await firing())!;
    expect(held).toMatchObject({
      handoff: false,
      engineUnsent: true,
      requestId: expect.any(String),
    });
    expect(await host.store.requests.get(held.requestId!)).toMatchObject({
      kind: "plugin.approval",
      status: "pending",
    });
    await testRpcData(
      host.origin,
      "commands.dispatch",
      {
        type: "request.respond",
        idempotencyKey: randomUUID(),
        requestId: held.requestId!,
        expectedRevision: (await host.store.requests.revision(held.requestId!))!,
        response: { kind: "choice", optionId: "accept" },
      },
      { headers: host.ownerHeaders },
    );
    await expectFiring("completed");
    expect(await firing()).toMatchObject({
      id: held.id,
      handoff: true,
      admittedAccessMode: "approval-required",
      terminalEvidenceAt: expect.any(Date),
      contactLostAt: null,
    });
  });

  it("stops an in-flight schedule and removes its enabler authority on Disconnect", async () => {
    const database = host.store.database;
    const agent = await connectAgent(host, { scope: "everything" });
    close.unshift(() => agent.close());
    const { session } = await beginAgentSession(database, {
      userId: host.ownerId,
      agentConnectionId: agent.id,
    });
    const configured = await agent.call("opensteer_command", {
      taskId: session.threadId,
      command: {
        type: "plugins.schedule.configure",
        pluginId,
        schedule: "disconnect",
        enabled: true,
        idempotencyKey: randomUUID(),
      },
    });
    expect(configured.structuredContent).toMatchObject({ status: "done" });
    await sql`update plugin_engine.plugin_engine_schedules
      set next_at = (now() at time zone 'UTC') - interval '1 second'
      where app = ${pluginId} and name = 'disconnect'`.execute(database);
    const firing = () =>
      database
        .selectFrom("pluginExecutions")
        .selectAll()
        .where("connectionId", "=", agent.id)
        .where("scheduledRunId", "is not", null)
        .executeTakeFirst();
    await waitForCondition(async () => (await firing())?.handoff === true);
    await testRpcData(
      host.origin,
      "commands.dispatch",
      {
        type: "connection.revoke",
        connectionId: agent.id,
        idempotencyKey: randomUUID(),
      },
      { headers: host.ownerHeaders },
    );
    expect(
      await database
        .selectFrom("pluginScheduleAuthority")
        .selectAll()
        .where("enablerConnectionId", "=", agent.id)
        .execute(),
    ).toEqual([]);
    await waitForCondition(async () => Boolean((await firing())?.terminalEvidenceAt));
    expect(await firing()).toMatchObject({ state: "interrupted", contactLostAt: expect.any(Date) });
  });

  async function supervisedRun(key: string) {
    const owner = { headers: host.ownerHeaders };
    const task = await testRpcData(
      host.origin,
      "commands.dispatch",
      {
        accessMode: "approval-required",
        environmentId: machine.environmentId,
        harnessInstanceId: machine.harnessInstanceId,
        idempotencyKey: randomUUID(),
        modelSelection: {
          modelId: "gpt-5.6-sol",
          options: { effort: "low" },
          providerId: "openai",
        },
        title: key,
        type: "thread.create",
      },
      owner,
    );
    if (task.type !== "thread.create") throw new Error("Missing task");
    const run = await dispatchCallerRun(host, machine, {
      key,
      title: key,
      threadId: task.thread.id,
    });
    close.unshift(() => run.complete());
    const gateway = await integrationGateway(run.integrationTools);
    close.unshift(() => gateway.close());
    return { run, gateway };
  }

  it("uses the asking Run's lineage when the resource tool enables a schedule", async () => {
    const { run, gateway } = await supervisedRun("schedule-tool-enabler");
    const database = host.store.database;
    const result = await gateway.call("opensteer_plugin_resource_update", {
      pluginId,
      change: { action: "schedule.configure", schedule: "asking", enabled: true },
    });
    const requestId = RequestIdSchema.parse(result.requestId);
    expect(result).toMatchObject({ status: "pending" });
    const authority = () =>
      database
        .selectFrom("pluginScheduleAuthority")
        .selectAll()
        .where("pluginId", "=", pluginId)
        .where("scheduleName", "=", "asking")
        .executeTakeFirst();
    expect(await authority()).toBeUndefined();
    expect(await host.store.requests.get(requestId)).toMatchObject({
      originatingRunId: run.runId,
      status: "pending",
    });
    expect(
      await testRpcData(
        host.origin,
        "commands.dispatch",
        {
          type: "request.command.approve",
          idempotencyKey: randomUUID(),
          requestId,
          expectedRevision: (await host.store.requests.revision(requestId))!,
        },
        { headers: host.ownerHeaders },
      ),
    ).toMatchObject({ outcome: { status: "done" } });
    expect(await authority()).toMatchObject({
      enablerThreadId: run.threadId,
      enablerConnectionId: null,
      modeCeiling: "approval-required",
    });
  });

  it.each([
    {
      schedule: "disable",
      status: "cancelled",
      state: "cancelled",
      reason: null,
      request: "cancelled",
    },
    {
      schedule: "decline",
      status: "denied",
      state: "failed",
      reason: "ApprovalDeclined",
      request: "declined",
    },
    {
      schedule: "version",
      status: "failed",
      state: "failed",
      reason: "stale",
      request: "cancelled",
    },
  ])(
    "settles an unsent firing on $schedule",
    async ({ schedule, status, state, reason, request }) => {
      const database = host.store.database;
      const owner = { headers: host.ownerHeaders };
      const agent = await connectAgent(host, { scope: "everything" }, "approval-required");
      close.unshift(() => agent.close());
      const proposal = await agent.call("opensteer_command", {
        command: { type: "plugins.schedule.configure", pluginId, schedule, enabled: true },
      });
      expect(proposal.structuredContent).toMatchObject({ status: "pending" });
      const proposalId = RequestIdSchema.parse(proposal.structuredContent?.requestId);
      expect(
        await testRpcData(
          host.origin,
          "commands.dispatch",
          {
            type: "request.command.approve",
            idempotencyKey: randomUUID(),
            requestId: proposalId,
            expectedRevision: (await host.store.requests.revision(proposalId))!,
          },
          owner,
        ),
      ).toMatchObject({ outcome: { status: "done" } });
      const due = await sql`update plugin_engine.plugin_engine_schedules
      set next_at = (now() at time zone 'UTC') - interval '1 second'
      where app = ${pluginId} and name = ${schedule}`.execute(database);
      expect(due.numAffectedRows).toBe(1n);
      const firing = () =>
        database
          .selectFrom("pluginExecutions")
          .selectAll()
          .where("connectionId", "=", agent.id)
          .where("scheduledRunId", "is not", null)
          .executeTakeFirst();
      const engineRun = async () =>
        (
          await sql`select status, failure from plugin_engine.plugin_engine_scheduled_runs
          where app = ${pluginId} and name = ${schedule}`.execute(database)
        ).rows;
      await vi.waitFor(
        async () =>
          expect((await firing())?.state, `Engine runs: ${JSON.stringify(await engineRun())}`).toBe(
            "waiting",
          ),
        { timeout: 15_000 },
      );
      const held = (await firing())!;
      const requestId = held.requestId!;
      expect(held).toMatchObject({ handoff: false, engineUnsent: true });
      expect(await host.store.requests.get(requestId)).toMatchObject({ status: "pending" });
      if (schedule === "disable")
        await testRpcData(
          host.origin,
          "commands.dispatch",
          {
            type: "plugins.schedule.configure",
            idempotencyKey: randomUUID(),
            pluginId,
            schedule,
            enabled: false,
          },
          owner,
        );
      else if (schedule === "decline")
        await testRpcData(
          host.origin,
          "commands.dispatch",
          {
            type: "request.respond",
            idempotencyKey: randomUUID(),
            requestId,
            expectedRevision: (await host.store.requests.revision(requestId))!,
            response: { kind: "choice", optionId: "decline" },
          },
          owner,
        );
      else {
        const updated = await publishSandbox(host, {
          name: "Ticker",
          folder: "ticker",
          pluginId,
          files: tickerFiles.map((file) =>
            file.path === "index.ts"
              ? {
                  ...file,
                  content: file.content.replace(
                    'return "ticked " + source;',
                    'return "updated " + source;',
                  ),
                }
              : file,
          ),
        });
        expect(updated.pluginId).toBe(pluginId);
      }
      await vi.waitFor(
        async () =>
          expect(
            (await firing())?.terminalEvidenceAt,
            `Engine runs: ${JSON.stringify(await engineRun())}`,
          ).toBeInstanceOf(Date),
        { timeout: 15_000 },
      );
      expect(await firing()).toMatchObject({
        id: held.id,
        state,
        reason,
        handoff: false,
        contactLostAt: null,
      });
      expect(await host.store.requests.get(requestId)).toMatchObject({ status: request });
      const engine =
        await sql`select status, failure from plugin_engine.plugin_engine_scheduled_runs
      where id = ${held.scheduledRunId}`.execute(database);
      expect(engine.rows).toEqual([{ status, failure: reason }]);
    },
  );
});
