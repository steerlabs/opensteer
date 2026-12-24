import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import {
  ModelSelectionSchema,
  type AgentGrant,
  type RequestId,
  type ThreadAccessMode,
} from "@opensteer/core";
import { PluginStore } from "@opensteer/database";
import { sql } from "kysely";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { z } from "zod";
import { agentCommandDoor } from "../commands/agent-door.js";
import { dispatchCommand } from "../commands/dispatch.js";
import { firingCallerOf, runCallerOf } from "../commands/door-callers.test-support.js";
import { connectAgent } from "../runtime/connected-agent.test-support.js";
import {
  connectCallerMachine,
  dispatchCallerRun,
  waitForValue,
} from "../runtime/private-machine-host.test-support.js";
import { hostInternalRoutePaths } from "../server/internal-routes.js";
import { testRpcData, testRpcRequest } from "../server/test-host-api-request.js";
import { hostError } from "./parts/sandbox-part.js";
import {
  pluginFixture,
  runnerHome,
  type FixtureOwner,
} from "./parts/server-runner.test-support.js";

const calendar = {
  kind: "plugin",
  target: { kind: "installed", pluginId: "calendar" },
  access: "read",
} as const;
const everyAccount = { scope: "selected" as const, tasks: true, resources: [calendar] };
const limitedCalendar = {
  ...everyAccount,
  resources: [{ ...calendar, accounts: [{ accountId: "acc_work", access: "read" as const }] }],
};
const everything: AgentGrant = { scope: "everything" };
const tasksOnly: AgentGrant = { scope: "selected", tasks: true, resources: [] };

const sandboxSource = (answer: number) => `
import { defineApp, object, query, router } from "apps";
const count = query({ input: object({}) }, async () => ${answer});
export default defineApp({}, { tools: router({ count }) });`;

type Home = Awaited<ReturnType<typeof pluginHome>>;

async function pluginHome(owner: FixtureOwner) {
  const { pluginFixtureFiles, pluginFixtureRegistry } = await pluginFixture();
  const registry = await pluginFixtureRegistry(undefined, pluginFixtureFiles(1));
  owner.onTestFinished(() => registry.close());
  const home = await runnerHome(owner, {
    pluginCatalog: { url: `${registry.origin}/catalog` },
    pluginEngine: {
      npmRegistry: registry.origin,
      selfOrigin: { origin: "https://api.fixture.invalid", address: registry.address },
    },
  });
  const write = async (folder: string, files: readonly { path: string; content: string }[]) => {
    for (const { path, content } of files) {
      const file = join(home.host.agentHome.path, folder, path);
      await mkdir(dirname(file), { recursive: true });
      await writeFile(file, content);
    }
  };
  const base = pluginFixtureFiles(1).filter((file) => file.path !== "index.ts");
  await write("plain", [...base, { path: "index.ts", content: sandboxSource(1) }]);
  await write("site", [{ path: "index.html", content: "<h1>Static page</h1>" }]);

  const { database } = home.host.store;
  const makeStale = () =>
    database
      .updateTable("authSessions")
      .set({ signedInAt: new Date(Date.now() - 60 * 60_000) })
      .execute();

  const dispatch = async (
    command: { readonly type: string } & Readonly<Record<string, unknown>>,
  ) => {
    const headers: Record<string, string> = { ...home.host.ownerHeaders };
    const response = await testRpcRequest(home.host.origin, "commands.dispatch", command as never, {
      headers,
    });
    return (await response.json()) as
      | { readonly ok: true; readonly data: Record<string, unknown> }
      | {
          readonly ok: false;
          readonly error: {
            readonly code: string;
            readonly reason?: string;
            readonly message: string;
          };
        };
  };

  const liveBinding = (pluginId: string) =>
    database
      .selectFrom("agentConnections")
      .select(["id", "grant", "accessMode", "parentConnectionId", "pluginVersion"])
      .where("userId", "=", home.host.ownerId)
      .where("pluginId", "=", pluginId)
      .where("revokedAt", "is", null)
      .executeTakeFirst();

  return {
    ...home,
    base,
    makeStale,
    dispatch,
    liveBinding,
  };
}

let home!: Home;
const cleanup: (() => unknown)[] = [];
beforeAll(async () => {
  home = await pluginHome({
    onTestFinished: (fn) => {
      cleanup.push(fn);
    },
  });
}, 180_000);
afterAll(async () => {
  for (const fn of cleanup.reverse()) await fn();
}, 60_000);
beforeEach(async () => {
  await home.makeStale();
});

it("lets the owner create, change and remove a plugin connection directly", async () => {
  const published = await home.dispatch({
    type: "plugins.publish",
    name: "Connection set target",
    idempotencyKey: randomUUID(),
    parts: { pages: { path: "site" } },
  });
  expect(published).toMatchObject({ ok: true });
  if (!published.ok) throw new Error(published.error.message);
  const pluginId = published.data.pluginId as string;

  const set = (
    connection: {
      grant: AgentGrant;
      accessMode: ThreadAccessMode;
    } | null,
  ) => {
    const command = {
      type: "plugins.connection.set",
      pluginId,
      idempotencyKey: randomUUID(),
      connection,
    };
    return home.dispatch(command);
  };

  expect(await set({ grant: tasksOnly, accessMode: "approval-required" })).toMatchObject({
    ok: true,
  });
  expect(await home.liveBinding(pluginId)).toMatchObject({
    grant: tasksOnly,
    accessMode: "approval-required",
  });

  // Unchanged rebind never asks.
  expect(await set({ grant: tasksOnly, accessMode: "approval-required" })).toMatchObject({
    ok: true,
  });

  expect(await set({ grant: tasksOnly, accessMode: "full-access" })).toMatchObject({
    ok: true,
  });
  expect(await home.liveBinding(pluginId)).toMatchObject({ accessMode: "full-access" });

  expect(await set({ grant: everything, accessMode: "full-access" })).toMatchObject({
    ok: true,
  });
  expect(await home.liveBinding(pluginId)).toMatchObject({
    grant: everything,
    accessMode: "full-access",
  });

  // The grant is what was sent: accounts left out are every account.
  for (const grant of [limitedCalendar, everyAccount]) {
    expect(await set({ grant, accessMode: "full-access" })).toMatchObject({ ok: true });
    expect((await home.liveBinding(pluginId))?.grant).toEqual(grant);
  }

  // Narrowing grant, lowering mode, and removing never ask.
  expect(await set({ grant: tasksOnly, accessMode: "full-access" })).toMatchObject({ ok: true });
  expect(await set({ grant: tasksOnly, accessMode: "approval-required" })).toMatchObject({
    ok: true,
  });
  expect(await set(null)).toMatchObject({ ok: true });
  expect(await home.liveBinding(pluginId)).toBeUndefined();
});

it.for(["pages", "sandbox"] as const)(
  "lets the owner publish (%s) with new, widened, inherited or removed connections",
  { timeout: 240_000 },
  async (kind) => {
    const parts = kind === "pages" ? { pages: { path: "site" } } : { sandbox: { path: "plain" } };
    const name = `Publish binding ${kind}`;
    const publish = (input: {
      readonly pluginId?: string;
      readonly connection?: { grant: AgentGrant; accessMode: ThreadAccessMode } | null;
    }) => {
      const command = {
        type: "plugins.publish",
        name,
        idempotencyKey: randomUUID(),
        parts,
        ...(input.pluginId ? { pluginId: input.pluginId } : {}),
        ...(input.connection !== undefined ? { connection: input.connection } : {}),
      };
      return home.dispatch(command);
    };

    const created = await publish({
      connection: { grant: tasksOnly, accessMode: "approval-required" },
    });
    expect(created).toMatchObject({ ok: true });
    if (!created.ok) throw new Error(created.error.message);
    const pluginId = created.data.pluginId as string;
    expect(await home.liveBinding(pluginId)).toMatchObject({
      grant: tasksOnly,
      accessMode: "approval-required",
      pluginVersion: 1,
    });

    // Unchanged connection rebind on republish never asks.
    expect(
      await publish({
        pluginId,
        connection: { grant: tasksOnly, accessMode: "approval-required" },
      }),
    ).toMatchObject({ ok: true, data: { pluginId, version: 2 } });

    // Omitting `connection` (inherits existing binding) never asks.
    expect(await publish({ pluginId })).toMatchObject({ ok: true, data: { pluginId, version: 3 } });

    expect(
      await publish({ pluginId, connection: { grant: tasksOnly, accessMode: "full-access" } }),
    ).toMatchObject({ ok: true, data: { pluginId, version: 4 } });

    expect(
      await publish({ pluginId, connection: { grant: everything, accessMode: "full-access" } }),
    ).toMatchObject({ ok: true, data: { pluginId, version: 5 } });

    // Narrowing grant, lowering mode, and removing (`connection: null`) never ask.
    expect(
      await publish({ pluginId, connection: { grant: tasksOnly, accessMode: "auto" } }),
    ).toMatchObject({ ok: true, data: { pluginId, version: 6 } });
    expect(await home.liveBinding(pluginId)).toMatchObject({
      grant: tasksOnly,
      accessMode: "auto",
      pluginVersion: 6,
    });
    // The grant is what was sent: accounts left out are every account.
    for (const grant of [everyAccount, limitedCalendar]) {
      expect(await publish({ pluginId, connection: { grant, accessMode: "auto" } })).toMatchObject({
        ok: true,
      });
      expect((await home.liveBinding(pluginId))?.grant).toEqual(grant);
    }
    // Without `connection` the next version keeps exactly what is stored.
    expect(await publish({ pluginId })).toMatchObject({ ok: true });
    expect((await home.liveBinding(pluginId))?.grant).toEqual(limitedCalendar);
    expect(await publish({ pluginId, connection: null })).toMatchObject({
      ok: true,
      data: { pluginId, version: 10 },
    });
    expect(await home.liveBinding(pluginId)).toBeUndefined();
  },
);

it("keeps delegation within the live grant and runs supervised proposals on owner approval", async (test) => {
  const { host, db } = home;

  // 1. Full-access agent delegating within its own grant: runs `now`, no ask.
  const fullAgent = await connectAgent(host, everything, "full-access");
  test.onTestFinished(() => fullAgent.close());
  const published = await fullAgent.call("opensteer_command", {
    command: {
      type: "plugins.publish",
      name: "Agent delegated plugin",
      idempotencyKey: randomUUID(),
      parts: { pages: { path: "site" } },
      connection: { grant: tasksOnly, accessMode: "auto" },
    },
  });
  expect(published.isError).not.toBe(true);
  expect(published.structuredContent).toMatchObject({
    status: "done",
    result: { type: "plugins.publish" },
  });
  const agentPlugin = await db
    .selectFrom("plugins")
    .select("id")
    .where("name", "=", "Agent delegated plugin")
    .executeTakeFirstOrThrow();
  expect(await home.liveBinding(agentPlugin.id)).toMatchObject({
    grant: tasksOnly,
    accessMode: "auto",
    parentConnectionId: fullAgent.id,
  });

  // Full-access agent updating its own plugin's connection within its grant: runs `now`.
  const widenedByAgent = await fullAgent.call("opensteer_command", {
    command: {
      type: "plugins.connection.set",
      pluginId: agentPlugin.id,
      idempotencyKey: randomUUID(),
      connection: { grant: everything, accessMode: "full-access" },
    },
  });
  expect(widenedByAgent.isError).not.toBe(true);
  expect(widenedByAgent.structuredContent).toEqual({
    status: "done",
    result: { type: "plugins.connection.set" },
  });
  expect(await home.liveBinding(agentPlugin.id)).toMatchObject({
    grant: everything,
    accessMode: "full-access",
    parentConnectionId: fullAgent.id,
  });

  // 2. A tasks-only connection cannot publish a plugin, regardless of its proposed grant.
  const narrowAgent = await connectAgent(host, tasksOnly, "full-access");
  test.onTestFinished(() => narrowAgent.close());
  const beyondGrant = await narrowAgent.call("opensteer_command", {
    command: {
      type: "plugins.publish",
      name: "Beyond grant",
      idempotencyKey: randomUUID(),
      parts: { pages: { path: "site" } },
      connection: { grant: everything, accessMode: "full-access" },
    },
  });
  expect(beyondGrant.structuredContent).toEqual({
    error: {
      code: "access_denied",
      message: "This connection doesn't have access to that command.",
      next: null,
    },
  });

  // 3. Agent below Full access (`approval-required`): gets `pending` until the person approves.
  const supervised = await connectAgent(host, everything, "approval-required");
  test.onTestFinished(() => supervised.close());
  const proposedPublishCommand = {
    type: "plugins.publish" as const,
    name: "Supervised bound plugin",
    parts: { pages: { path: "site" } },
    connection: { grant: tasksOnly, accessMode: "approval-required" as const },
  };
  const proposed = await supervised.call("opensteer_command", {
    command: { ...proposedPublishCommand, idempotencyKey: randomUUID() },
  });
  const { requestId } = z
    .object({ status: z.literal("pending"), requestId: z.string() })
    .parse(proposed.structuredContent);
  const revision = (await host.store.requests.revision(requestId as never))!;

  expect((await host.store.requests.get(requestId as never))?.status).toBe("pending");
  expect(
    await db
      .selectFrom("plugins")
      .select("id")
      .where("name", "=", "Supervised bound plugin")
      .execute(),
  ).toEqual([]);

  const approvedPublish = await home.dispatch({
    type: "request.command.approve",
    requestId,
    expectedRevision: revision,
    idempotencyKey: randomUUID(),
  });
  expect(approvedPublish, JSON.stringify(approvedPublish)).toMatchObject({
    ok: true,
    data: { outcome: { status: "done" } },
  });
  const supervisedPlugin = await db
    .selectFrom("plugins")
    .select("id")
    .where("name", "=", "Supervised bound plugin")
    .executeTakeFirstOrThrow();
  expect(await home.liveBinding(supervisedPlugin.id)).toMatchObject({
    grant: tasksOnly,
    accessMode: "approval-required",
    parentConnectionId: supervised.id,
  });

  const proposedWiden = {
    type: "plugins.connection.set" as const,
    pluginId: supervisedPlugin.id,
    connection: { grant: everything, accessMode: "approval-required" as const },
  };
  const askedWiden = await supervised.call("opensteer_command", {
    command: { ...proposedWiden, idempotencyKey: randomUUID() },
  });
  const { requestId: widenReqId } = z
    .object({ status: z.literal("pending"), requestId: z.string() })
    .parse(askedWiden.structuredContent);
  const widenRev = (await host.store.requests.revision(widenReqId as never))!;
  expect((await host.store.requests.get(widenReqId as never))?.status).toBe("pending");
  expect(await home.liveBinding(supervisedPlugin.id)).toMatchObject({ grant: tasksOnly });
  expect(
    await home.dispatch({
      type: "request.command.approve",
      requestId: widenReqId,
      expectedRevision: widenRev,
      idempotencyKey: randomUUID(),
    }),
  ).toMatchObject({ ok: true, data: { outcome: { status: "done" } } });
  expect(await home.liveBinding(supervisedPlugin.id)).toMatchObject({ grant: everything });

  for (const extra of [{}, { connection: null }] as const) {
    const plainName = `Supervised plain ${randomUUID().slice(0, 8)}`;
    const askedPlain = await supervised.call("opensteer_command", {
      command: {
        type: "plugins.publish",
        name: plainName,
        idempotencyKey: randomUUID(),
        parts: { pages: { path: "site" } },
        ...extra,
      },
    });
    const { requestId: plainReqId } = z
      .object({ status: z.literal("pending"), requestId: z.string() })
      .parse(askedPlain.structuredContent);
    const plainRev = (await host.store.requests.revision(plainReqId as never))!;
    expect(
      await home.dispatch({
        type: "request.command.approve",
        requestId: plainReqId,
        expectedRevision: plainRev,
        idempotencyKey: randomUUID(),
      }),
    ).toMatchObject({ ok: true, data: { outcome: { status: "done" } } });
  }
});

it(
  "refuses sandbox widening across IPC without owner approval or a live parent",
  { timeout: 240_000 },
  async () => {
    const { host, db } = home;

    // 1. Direct engine install with a widening binding and neither `person` nor a
    // parent connection (`widening` omitted, or `parent-delegation` with `originConnectionId: null`):
    // refused, nothing written.
    for (const [label, extraBinding] of [
      ["omitted widening", {}],
      ["parent-delegation with no parent", { widening: "parent-delegation" as const }],
    ] as const) {
      const unconfirmedName = `Unconfirmed sandbox (${label})`;
      const key = randomUUID();
      const reservation = await new PluginStore(db).reserve({
        ownerId: host.ownerId,
        name: unconfirmedName,
        callerKey: "person",
        publishKey: key,
      });
      if (reservation.kind !== "reserved") throw new Error("Expected reserved draft");
      await expect(
        host.runtime.plugins
          .install(
            {
              kind: "files",
              files: [...home.base, { path: "index.ts", content: sandboxSource(99) }],
              name: unconfirmedName,
              key: JSON.stringify(["person", "plugins.publish", key]),
              publication: {
                commit: {
                  ownerId: host.ownerId,
                  pluginId: reservation.pluginId,
                  nextVersion: reservation.nextVersion,
                  callerKey: "person",
                  publishKey: key,
                  name: unconfirmedName,
                  pages: null,
                  server: null,
                  pageSource: null,
                  binding: {
                    originConnectionId: null,
                    subject: { kind: "person" },
                    connection: { grant: everything, accessMode: "full-access" },
                    ...extraBinding,
                  },
                },
                publisher: { subject: { kind: "person" }, homeSource: true },
              },
            },
            { caller: "personal", mode: "automatic" },
          )
          .catch(hostError),
      ).rejects.toMatchObject({ code: "forbidden", reason: "authority-changed" });
      expect(
        await db
          .selectFrom("pluginVersions")
          .select("version")
          .where("pluginId", "=", reservation.pluginId)
          .execute(),
      ).toEqual([]);
      expect(await home.liveBinding(reservation.pluginId)).toBeUndefined();
      expect(
        (
          await sql<{ name: string }>`select name from plugin_engine.plugin_engine_apps
            where name = ${unconfirmedName}`.execute(db)
        ).rows,
      ).toEqual([]);
      await new PluginStore(db).remove(host.ownerId, reservation.pluginId, { draft: true });
    }
  },
);

it("lets the owner re-parent a narrowed agent's binding to none, even with unchanged stored values", async () => {
  const { host, db } = home;
  const agent = await connectAgent(host, everything, "full-access");
  try {
    // 1. Connected agent creates a plugin binding with `{scope:"everything"}` at `full-access`.
    const published = await agent.call("opensteer_command", {
      command: {
        type: "plugins.publish",
        name: "Reparented plugin",
        idempotencyKey: randomUUID(),
        parts: { pages: { path: "site" } },
        connection: { grant: everything, accessMode: "full-access" },
      },
    });
    expect(published.structuredContent).toMatchObject({
      status: "done",
      result: { type: "plugins.publish" },
    });
    const row = await db
      .selectFrom("plugins")
      .select("id")
      .where("ownerId", "=", host.ownerId)
      .where("name", "=", "Reparented plugin")
      .executeTakeFirstOrThrow();
    expect(await home.liveBinding(row.id)).toMatchObject({
      grant: everything,
      accessMode: "full-access",
      parentConnectionId: agent.id,
    });

    // Same parent, unchanged stored values: not asked.
    const unchanged = await agent.call("opensteer_command", {
      command: {
        type: "plugins.connection.set",
        pluginId: row.id,
        idempotencyKey: randomUUID(),
        connection: { grant: everything, accessMode: "full-access" },
      },
    });
    expect(unchanged.structuredContent).toMatchObject({
      status: "done",
      result: { type: "plugins.connection.set" },
    });

    // 2. Narrow the connected agent to `tasksOnly`.
    expect(
      await home.dispatch({
        type: "connection.update",
        connectionId: agent.id,
        expectedRevision: 1,
        grant: tasksOnly,
        idempotencyKey: randomUUID(),
      }),
    ).toMatchObject({ ok: true });

    const reparentCommand = {
      type: "plugins.connection.set",
      pluginId: row.id,
      idempotencyKey: randomUUID(),
      connection: { grant: everything, accessMode: "full-access" as const },
    };
    expect(await home.liveBinding(row.id)).toMatchObject({
      grant: everything,
      accessMode: "full-access",
      parentConnectionId: agent.id,
    });

    expect(await home.dispatch(reparentCommand)).toMatchObject({
      ok: true,
    });
    expect(await home.liveBinding(row.id)).toMatchObject({
      grant: everything,
      accessMode: "full-access",
      parentConnectionId: null,
    });
    expect(
      await home.dispatch({
        type: "connection.revoke",
        connectionId: agent.id,
        idempotencyKey: randomUUID(),
      }),
    ).toMatchObject({ ok: true });
    expect(await home.liveBinding(row.id)).toMatchObject({
      grant: everything,
      accessMode: "full-access",
      parentConnectionId: null,
    });
  } finally {
    await agent.close();
  }
});

it(
  "asks for approval when a connectionless Run or automation creates or widens a plugin connection, while allowing narrowing, removal, and connectionless publish",
  { timeout: 240_000 },
  async () => {
    const { host, db } = home;
    const machine = await connectCallerMachine(host, {
      name: "Plugin caller machine",
      token: host.hostingRunnerEnrollmentToken,
      automations: true,
    });
    const clients: Client[] = [];
    const mcp = async (bearer: string) => {
      const client = new Client({ name: "plugin-caller", version: "1" });
      clients.push(client);
      await client.connect(
        new StreamableHTTPClientTransport(new URL(hostInternalRoutePaths.mcp, host.origin), {
          requestInit: { headers: { authorization: `Bearer ${bearer}` } },
        }) as unknown as Transport,
      );
      return client;
    };
    const callTool = async (client: Client, name: string, args: Record<string, unknown>) =>
      (await client.callTool({ name, arguments: args })) as {
        isError?: boolean;
        structuredContent?: Record<string, unknown>;
      };

    try {
      // Start a Full-access Run of the person's own (`execution.agentConnection` is null).
      const createdThread = await host.store.createThread({
        createdBy: host.ownerId,
        environmentId: machine.environmentId,
        harnessInstanceId: machine.harnessInstanceId,
        idempotencyKey: randomUUID(),
        modelSelection: ModelSelectionSchema.parse({
          modelId: "gpt-5.6-sol",
          options: { effort: "low" },
          providerId: "openai",
        }),
        title: "Person full-access Run",
        accessMode: "full-access",
      });
      const run = await dispatchCallerRun(host, machine, {
        key: `plugin-run-${randomUUID().slice(0, 8)}`,
        title: "Person full-access Run",
        threadId: createdThread.thread.id,
      });
      const runClient = await mcp(run.toolsToken);

      // `opensteer_commands` shows both commands as "now or ask".
      for (const type of ["plugins.publish", "plugins.connection.set"] as const) {
        expect(
          (await callTool(runClient, "opensteer_commands", { type })).structuredContent,
        ).toMatchObject({
          type,
          answer: "now or ask",
        });
      }

      // 1. Publishing without `connection` runs now with no ask.
      const plainPublish = await callTool(runClient, "opensteer_command", {
        command: {
          type: "plugins.publish",
          name: "Run plain plugin",
          idempotencyKey: randomUUID(),
          parts: { pages: { path: "site" } },
        },
      });
      expect(plainPublish.structuredContent).toMatchObject({
        status: "done",
        result: { type: "plugins.publish" },
      });
      const plainPlugin = await db
        .selectFrom("plugins")
        .select("id")
        .where("ownerId", "=", host.ownerId)
        .where("name", "=", "Run plain plugin")
        .executeTakeFirstOrThrow();
      expect(await home.liveBinding(plainPlugin.id)).toBeUndefined();

      // 2. Creating a plugin's connection via `plugins.connection.set` gets an approval request at the
      // door and opens a pending Request via MCP without writing anything.
      const createCmd = {
        type: "plugins.connection.set" as const,
        pluginId: plainPlugin.id,
        idempotencyKey: randomUUID(),
        connection: { grant: everything, accessMode: "full-access" as const },
      };
      const runGrant = await db
        .selectFrom("grants")
        .select(["runId", "runnerId", "runnerBootId", "bindingGeneration"])
        .where("runId", "=", run.runId)
        .where("status", "=", "active")
        .executeTakeFirstOrThrow();
      const runCaller = runCallerOf({
        userId: host.ownerId,
        threadId: createdThread.thread.id,
        runId: runGrant.runId,
        environmentId: machine.environmentId,
        runnerId: runGrant.runnerId,
        runnerBootId: runGrant.runnerBootId,
        bindingGeneration: runGrant.bindingGeneration,
      });
      const door = agentCommandDoor({
        database: db,
        registry: {} as never,
        secretDigestKey: Buffer.alloc(32, 0x44),
      });
      expect(await dispatchCommand(runCaller, createCmd, door)).toEqual({
        status: "ask",
        reason: "approval",
      });
      const pendingRequest = (type: string) =>
        waitForValue(() =>
          db
            .selectFrom("requests")
            .select(["id", "command"])
            .where("status", "=", "pending")
            .where("requestedBy", "=", host.ownerId)
            .where(sql<boolean>`command->>'type' = ${type}`)
            .orderBy("createdAt", "desc")
            .executeTakeFirst(),
        );

      const askedSet = callTool(runClient, "opensteer_command", { command: createCmd });
      const setReq = await pendingRequest("plugins.connection.set");
      const setReqId = setReq.id;
      expect(await home.liveBinding(plainPlugin.id)).toBeUndefined();

      const setRev = (await host.store.requests.revision(setReqId))!;
      expect((await host.store.requests.get(setReqId))?.status).toBe("pending");
      expect(await home.liveBinding(plainPlugin.id)).toBeUndefined();

      // Approving creates the unparented binding.
      expect(
        await home.dispatch({
          type: "request.command.approve",
          requestId: setReqId,
          expectedRevision: setRev,
          idempotencyKey: randomUUID(),
        }),
      ).toMatchObject({ ok: true, data: { outcome: { status: "done" } } });
      // The held command returns its actual outcome, just like a later request read.
      const receipt = (await askedSet).structuredContent;
      expect(receipt).toMatchObject({
        status: "answered",
        requestId: setReqId,
        outcome: { status: "done" },
      });
      expect(receipt).not.toHaveProperty("waitingFor");
      expect(receipt).not.toHaveProperty("onPending");
      expect(await home.liveBinding(plainPlugin.id)).toMatchObject({
        grant: everything,
        accessMode: "full-access",
        parentConnectionId: null,
      });

      // 3. Narrowing, rebinding unchanged, and removing (`null`) all run with no ask.
      expect(
        (
          await callTool(runClient, "opensteer_command", {
            command: {
              type: "plugins.connection.set",
              pluginId: plainPlugin.id,
              idempotencyKey: randomUUID(),
              connection: { grant: tasksOnly, accessMode: "auto" },
            },
          })
        ).structuredContent,
      ).toMatchObject({ status: "done", result: { type: "plugins.connection.set" } });
      expect(
        (
          await callTool(runClient, "opensteer_command", {
            command: {
              type: "plugins.connection.set",
              pluginId: plainPlugin.id,
              idempotencyKey: randomUUID(),
              connection: { grant: tasksOnly, accessMode: "auto" },
            },
          })
        ).structuredContent,
      ).toMatchObject({ status: "done", result: { type: "plugins.connection.set" } });
      expect(
        (
          await callTool(runClient, "opensteer_command", {
            command: {
              type: "plugins.connection.set",
              pluginId: plainPlugin.id,
              idempotencyKey: randomUUID(),
              connection: null,
            },
          })
        ).structuredContent,
      ).toMatchObject({ status: "done", result: { type: "plugins.connection.set" } });
      expect(await home.liveBinding(plainPlugin.id)).toBeUndefined();

      // Accounts left out are every account, so sending that over a limited one asks, says so, and
      // writes nothing until the person says yes.
      const limit = { grant: limitedCalendar, accessMode: "auto" as const };
      const bind = (connection: typeof limit | null) =>
        home.dispatch({
          type: "plugins.connection.set",
          pluginId: plainPlugin.id,
          idempotencyKey: randomUUID(),
          connection,
        });
      expect(await bind(limit)).toMatchObject({ ok: true });
      const every = { ...limit, grant: everyAccount };
      const wider = {
        type: "plugins.connection.set" as const,
        pluginId: plainPlugin.id,
        idempotencyKey: randomUUID(),
        connection: every,
      };
      for (const command of [
        wider,
        {
          type: "plugins.publish" as const,
          pluginId: plainPlugin.id,
          name: "Run plain plugin",
          idempotencyKey: randomUUID(),
          parts: { pages: { path: "site" } },
          connection: every,
        },
      ])
        expect(await dispatchCommand(runCaller, command, door)).toEqual({
          status: "ask",
          reason: "approval",
        });
      const askedWider = callTool(runClient, "opensteer_command", { command: wider });
      const widerReq = await pendingRequest("plugins.connection.set");
      expect((await host.store.requests.get(widerReq.id))?.command?.gives).toBe(
        "It could also use a plugin (shown below), every account: can only read.",
      );
      expect((await home.liveBinding(plainPlugin.id))?.grant).toEqual(limitedCalendar);
      expect(
        await home.dispatch({
          type: "request.command.approve",
          requestId: widerReq.id,
          expectedRevision: (await host.store.requests.revision(widerReq.id))!,
          idempotencyKey: randomUUID(),
        }),
      ).toMatchObject({ ok: true, data: { outcome: { status: "done" } } });
      await askedWider;
      expect((await home.liveBinding(plainPlugin.id))?.grant).toEqual(everyAccount);
      expect(await bind(null)).toMatchObject({ ok: true });

      // The same for a plugin a connected agent made: the yes does what the card says, and from then
      // on that agent's new code asks, as it runs with what the person gave.
      const approve = async (requestId: RequestId) =>
        expect(
          await home.dispatch({
            type: "request.command.approve",
            requestId,
            expectedRevision: (await host.store.requests.revision(requestId))!,
            idempotencyKey: randomUUID(),
          }),
        ).toMatchObject({ ok: true, data: { outcome: { status: "done" } } });
      const maker = await connectAgent(host, everything, "full-access");
      try {
        const connection = { grant: everything, accessMode: "full-access" as const };
        const made = {
          type: "plugins.publish" as const,
          name: "Agent-made plugin",
          parts: { pages: { path: "site" } },
        };
        expect(
          (
            await maker.call("opensteer_command", {
              command: { ...made, idempotencyKey: randomUUID(), connection },
            })
          ).structuredContent,
        ).toMatchObject({ status: "done" });
        const { id: pluginId } = await db
          .selectFrom("plugins")
          .select("id")
          .where("ownerId", "=", host.ownerId)
          .where("name", "=", made.name)
          .executeTakeFirstOrThrow();
        const askedOwn = callTool(runClient, "opensteer_command", {
          command: {
            type: "plugins.connection.set",
            pluginId,
            idempotencyKey: randomUUID(),
            connection,
          },
        });
        const ownReq = await pendingRequest("plugins.connection.set");
        expect((await host.store.requests.get(ownReq.id))?.command?.gives).toMatch(
          /^This plugin would keep its access after you disconnect .+, which ends it now\.$/u,
        );
        await approve(ownReq.id);
        expect((await askedOwn).structuredContent).toMatchObject({ outcome: { status: "done" } });
        expect(await home.liveBinding(pluginId)).toMatchObject({
          ...connection,
          parentConnectionId: null,
          pluginVersion: 1,
        });

        const askedCode = maker.call("opensteer_command", {
          command: { ...made, pluginId, idempotencyKey: randomUUID() },
        });
        const codeReq = await pendingRequest("plugins.publish");
        expect((await host.store.requests.get(codeReq.id))?.command?.gives).toBe(
          "Its new code runs with all the access this plugin has.",
        );
        expect(await home.liveBinding(pluginId)).toMatchObject({ pluginVersion: 1 });
        await approve(codeReq.id);
        await askedCode;
        expect(await home.liveBinding(pluginId)).toMatchObject({
          ...connection,
          parentConnectionId: null,
          pluginVersion: 2,
        });
      } finally {
        await maker.close();
      }

      // 4. Creating a connection via `plugins.publish` also gets an approval request and writes nothing.
      const publishWithConn = {
        type: "plugins.publish" as const,
        name: "Run bound publish",
        idempotencyKey: randomUUID(),
        parts: { pages: { path: "site" } },
        connection: { grant: everything, accessMode: "full-access" as const },
      };
      expect(await dispatchCommand(runCaller, publishWithConn, door)).toEqual({
        status: "ask",
        reason: "approval",
      });
      const askedPub = callTool(runClient, "opensteer_command", { command: publishWithConn });
      const pubReq = await pendingRequest("plugins.publish");
      expect((await host.store.requests.get(pubReq.id))?.status).toBe("pending");
      expect(
        await db
          .selectFrom("plugins")
          .select("id")
          .where("ownerId", "=", host.ownerId)
          .where("name", "=", "Run bound publish")
          .executeTakeFirst(),
      ).toBeUndefined();
      const pubRev = (await host.store.requests.revision(pubReq.id))!;
      expect(
        await home.dispatch({
          type: "request.respond",
          requestId: pubReq.id,
          expectedRevision: pubRev,
          response: { kind: "external", value: { decision: "declined" } },
          idempotencyKey: randomUUID(),
        }),
      ).toMatchObject({ ok: true });
      expect((await askedPub).structuredContent).toMatchObject({
        status: "declined",
        requestId: pubReq.id,
      });

      // 5. A widening by the Run that slips past the door through a race (initially narrowed at the
      // door, then concurrently narrowed before the commit lock) is refused under the lock and
      // writes nothing.
      const raceSeed = {
        type: "plugins.publish" as const,
        name: "Run raced sandbox",
        idempotencyKey: randomUUID(),
        parts: { sandbox: { path: "plain" } },
        connection: { grant: everything, accessMode: "full-access" as const },
      };
      const seededRace = await home.dispatch(raceSeed);
      expect(seededRace).toMatchObject({ ok: true });
      if (!seededRace.ok) throw new Error(seededRace.error.message);
      const racePluginId = seededRace.data.pluginId as string;

      const inBuild = Promise.withResolvers<void>();
      const releaseBuild = Promise.withResolvers<void>();
      const realInstall = host.runtime.plugins.install.bind(host.runtime.plugins);
      vi.spyOn(host.runtime.plugins, "install").mockImplementationOnce(async (...args) => {
        inBuild.resolve();
        await releaseBuild.promise;
        return realInstall(...args);
      });

      const racedRunPublish = callTool(runClient, "opensteer_command", {
        command: {
          type: "plugins.publish",
          pluginId: racePluginId,
          name: "Run raced sandbox",
          idempotencyKey: randomUUID(),
          parts: { sandbox: { path: "plain" } },
          connection: { grant: tasksOnly, accessMode: "full-access" },
        },
      });
      try {
        await inBuild.promise;
        const liveBefore = await home.liveBinding(racePluginId);
        expect(liveBefore).toBeDefined();
        expect(
          await home.dispatch({
            type: "connection.update",
            connectionId: liveBefore!.id,
            expectedRevision: 1,
            grant: tasksOnly,
            accessMode: "approval-required",
            idempotencyKey: randomUUID(),
          }),
        ).toMatchObject({ ok: true });
        releaseBuild.resolve();
        const racedReply = await racedRunPublish;
        expect(racedReply.isError).toBe(true);
        expect(await home.liveBinding(racePluginId)).toMatchObject({
          grant: tasksOnly,
          accessMode: "approval-required",
          pluginVersion: 1,
        });
        expect(
          await db
            .selectFrom("pluginVersions")
            .select("version")
            .where("pluginId", "=", racePluginId)
            .execute(),
        ).toEqual([{ version: 1 }]);
      } finally {
        releaseBuild.resolve();
      }

      // 6. An automation firing of the person's own behaves the same as a Run.
      const triggerExecute = new Promise<{
        readonly mcpToken: string;
        readonly occurrenceId: string;
      }>((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error("Timed out waiting for trigger.execute")),
          15_000,
        );
        const onMessage = (raw: unknown) => {
          const parsed = JSON.parse(String(raw)) as {
            readonly type?: string;
            readonly command?: {
              readonly type?: string;
              readonly context?: {
                readonly occurrenceId?: string;
                readonly mcp?: { readonly token?: string };
              };
            };
          };
          if (
            parsed.type === "host.command" &&
            parsed.command?.type === "trigger.execute" &&
            parsed.command.context?.mcp?.token &&
            parsed.command.context.occurrenceId
          ) {
            clearTimeout(timer);
            machine.primary.socket.off("message", onMessage);
            resolve({
              mcpToken: parsed.command.context.mcp.token,
              occurrenceId: parsed.command.context.occurrenceId,
            });
          }
        };
        machine.primary.socket.on("message", onMessage);
      });
      const createdTrigger = (await testRpcData(
        host.origin,
        "commands.dispatch",
        {
          type: "trigger.create",
          idempotencyKey: randomUUID(),
          input: {
            anchorThreadId: createdThread.thread.id,
            name: "Plugin automation",
            source: {
              kind: "schedule",
              schedule: { kind: "cron", expression: "0 0 1 1 *", timezone: "UTC" },
            },
            script: { interpreter: null, text: "console.log('plugin automation')" },
          },
        } as never,
        { headers: host.ownerHeaders },
      )) as { trigger: { id: string } };
      await testRpcData(
        host.origin,
        "commands.dispatch",
        {
          type: "trigger.run",
          idempotencyKey: randomUUID(),
          triggerId: createdTrigger.trigger.id,
        } as never,
        { headers: host.ownerHeaders },
      );
      const { mcpToken, occurrenceId } = await triggerExecute;
      const firingCaller = await firingCallerOf(db, {
        userId: host.ownerId,
        threadId: createdThread.thread.id,
        occurrenceId: occurrenceId as never,
      });
      const firingClient = await mcp(mcpToken);

      // Automation creating a plugin connection gets an approval request and writes nothing.
      const autoSetCmd = {
        type: "plugins.connection.set" as const,
        pluginId: plainPlugin.id,
        idempotencyKey: randomUUID(),
        connection: { grant: everything, accessMode: "full-access" as const },
      };
      expect(await dispatchCommand(firingCaller, autoSetCmd, door)).toEqual({
        status: "ask",
        reason: "approval",
      });
      const askedAuto = callTool(firingClient, "opensteer_command", { command: autoSetCmd });
      const autoReq = await pendingRequest("plugins.connection.set");
      const autoReqId = autoReq.id;
      expect((await askedAuto).structuredContent).toMatchObject({
        status: "pending",
        requestId: autoReqId,
        waitingFor: "approval",
        onPending: "return",
      });
      expect((await host.store.requests.get(autoReqId))?.status).toBe("pending");
      expect(await home.liveBinding(plainPlugin.id)).toBeUndefined();

      // Approving creates it; then the automation narrows and removes with no ask.
      const autoRev = (await host.store.requests.revision(autoReqId))!;
      expect(
        await home.dispatch({
          type: "request.command.approve",
          requestId: autoReqId,
          expectedRevision: autoRev,
          idempotencyKey: randomUUID(),
        }),
      ).toMatchObject({ ok: true, data: { outcome: { status: "done" } } });
      expect(await home.liveBinding(plainPlugin.id)).toMatchObject({
        grant: everything,
        accessMode: "full-access",
        parentConnectionId: null,
      });

      expect(
        (
          await callTool(firingClient, "opensteer_command", {
            command: {
              type: "plugins.connection.set",
              pluginId: plainPlugin.id,
              idempotencyKey: randomUUID(),
              connection: { grant: tasksOnly, accessMode: "auto" },
            },
          })
        ).structuredContent,
      ).toMatchObject({ status: "done", result: { type: "plugins.connection.set" } });
      expect(
        (
          await callTool(firingClient, "opensteer_command", {
            command: {
              type: "plugins.connection.set",
              pluginId: plainPlugin.id,
              idempotencyKey: randomUUID(),
              connection: null,
            },
          })
        ).structuredContent,
      ).toMatchObject({ status: "done", result: { type: "plugins.connection.set" } });
      expect(await home.liveBinding(plainPlugin.id)).toBeUndefined();

      // Automation publishing without `connection` runs now with no ask.
      expect(
        (
          await callTool(firingClient, "opensteer_command", {
            command: {
              type: "plugins.publish",
              name: "Automation plain plugin",
              idempotencyKey: randomUUID(),
              parts: { pages: { path: "site" } },
            },
          })
        ).structuredContent,
      ).toMatchObject({ status: "done", result: { type: "plugins.publish" } });
    } finally {
      for (const client of clients.reverse()) await client.close().catch(() => {});
      await machine.close();
    }
  },
);
