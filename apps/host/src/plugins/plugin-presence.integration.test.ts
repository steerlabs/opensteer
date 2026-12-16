import { randomUUID, type KeyObject } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import {
  encodePresenceProof,
  presenceHeader,
  presenceInputDigest,
  presenceRequiredReason,
  type AgentGrant,
  type ThreadAccessMode,
  type ThreadId,
} from "@opensteer/core";
import { PluginAgentStore, PluginStore } from "@opensteer/database";
import { createPresenceSignature } from "@opensteer/runner-auth";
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
const legacyCalendar = { scope: "selected" as const, tasks: true, resources: [calendar] };
const limitedCalendar = {
  ...legacyCalendar,
  resources: [{ ...calendar, accounts: [{ accountId: "acc_work", access: "read" as const }] }],
};
const everything: AgentGrant = { scope: "everything" };
const tasksOnly: AgentGrant = { scope: "selected", tasks: true, resources: [] };

const sandboxSource = (answer: number) => `
import { defineApp, object, query, router } from "apps";
const count = query({ input: object({}) }, async () => ${answer});
export default defineApp({}, { tools: router({ count }) });`;

type Home = Awaited<ReturnType<typeof presenceHome>>;

async function presenceHome(owner: FixtureOwner) {
  const { pluginFixtureFiles, pluginFixtureRegistry } = await pluginFixture();
  const registry = await pluginFixtureRegistry(undefined, pluginFixtureFiles(1));
  owner.onTestFinished(() => registry.close());
  const home = await runnerHome(owner, {
    pluginEngine: {
      npmRegistry: registry.origin,
      catalogUrl: `${registry.origin}/catalog`,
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

  // Bind the owner's session to this Home's self device, signed by `host.hostingPrivateKey`.
  const { database } = home.host.store;
  const self = await database
    .selectFrom("deviceDrivers")
    .innerJoin("runners", "runners.id", "deviceDrivers.runnerId")
    .select(["deviceDrivers.deviceId", "deviceDrivers.runnerId"])
    .where("deviceDrivers.role", "=", "self")
    .where("deviceDrivers.detachedAt", "is", null)
    .where("runners.id", "=", home.host.agentHome.computerId)
    .executeTakeFirstOrThrow();
  const session = await database
    .selectFrom("authSessions")
    .select("id")
    .where("userId", "=", home.host.ownerId)
    .executeTakeFirstOrThrow();
  await database
    .updateTable("authSessions")
    .set({ deviceId: self.deviceId, signedInAt: new Date(Date.now() - 60 * 60_000) })
    .where("id", "=", session.id)
    .execute();
  const deployment = await database
    .selectFrom("deployments")
    .select("id")
    .where("singletonKey", "=", "primary")
    .executeTakeFirstOrThrow();

  const makeStale = () =>
    database
      .updateTable("authSessions")
      .set({ signedInAt: new Date(Date.now() - 60 * 60_000) })
      .where("id", "=", session.id)
      .execute();

  const signProof = (
    privateKey: KeyObject,
    command: { readonly type: string } & Readonly<Record<string, unknown>>,
  ) => {
    const issuedAt = new Date().toISOString();
    return encodePresenceProof({
      issuedAt,
      signature: createPresenceSignature(privateKey, {
        deploymentId: deployment.id,
        sessionId: session.id,
        command: command.type,
        inputDigest: presenceInputDigest(command),
        issuedAt,
      }),
    });
  };

  const dispatch = async (
    command: { readonly type: string } & Readonly<Record<string, unknown>>,
    options: {
      readonly proofFor?: { readonly type: string } & Readonly<Record<string, unknown>>;
    } = {},
  ) => {
    const headers: Record<string, string> = { ...home.host.ownerHeaders };
    if (options.proofFor)
      headers[presenceHeader] = signProof(home.host.hostingPrivateKey, options.proofFor);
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
  home = await presenceHome({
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

it("applies a reviewed account change only while the other plugin accounts are unchanged", async (test) => {
  const published = await home.dispatch({
    type: "plugins.publish",
    name: "Account settings",
    idempotencyKey: randomUUID(),
    parts: { pages: { path: "site" } },
  });
  if (!published.ok) throw new Error(published.error.message);
  const pluginId = published.data.pluginId as string;
  const { host } = home;
  const settings = new PluginAgentStore(host.store.database);
  const agent = await connectAgent(host, everything, "full-access");
  test.onTestFinished(() => agent.close());
  const personal = { accountId: "acc_personal", access: "read-write" as const };
  const work = { accountId: "acc_work", access: "read-write" as const };
  const initial = [personal, work];
  const changed = [personal, { ...work, access: "read" as const }];
  const set = { type: "plugins.access.set", pluginId, access: "all" };
  const propose = async (command: typeof set & Readonly<Record<string, unknown>>) => {
    const proposed = await agent.call("opensteer_command", { command });
    const { requestId } = z
      .object({ status: z.literal("pending"), requestId: z.string() })
      .parse(proposed.structuredContent);
    const revision = (await host.store.requests.revision(requestId as never))!;
    return () =>
      home.dispatch(
        {
          type: "request.command.approve",
          requestId,
          expectedRevision: revision,
          idempotencyKey: randomUUID(),
        },
        { proofFor: command },
      );
  };
  await settings.setAccess(host.ownerId, pluginId, "all", undefined, initial);
  const valid = await propose({ ...set, accountAccess: changed, expectedAccountAccess: initial });
  expect(await valid()).toMatchObject({ ok: true, data: { outcome: { status: "done" } } });
  expect(await settings.settings(host.ownerId)).toContainEqual(
    expect.objectContaining({ pluginId, accountAccess: changed }),
  );
  // An older Settings screen changes Personal after the agent changed Work.
  const olderEdit = {
    ...set,
    accountAccess: [{ ...personal, access: "read" }, work],
    expectedAccountAccess: initial,
  };
  expect(
    await home.dispatch({ ...olderEdit, idempotencyKey: randomUUID() }, { proofFor: olderEdit }),
  ).toMatchObject({
    ok: false,
    error: { code: "conflict" },
  });
  expect(await settings.settings(host.ownerId)).toContainEqual(
    expect.objectContaining({ pluginId, accountAccess: changed }),
  );
  const stale = await propose({ ...set, accountAccess: initial, expectedAccountAccess: changed });
  await settings.setAccess(host.ownerId, pluginId, "all", undefined, []);
  expect(await stale()).toMatchObject({
    ok: true,
    data: { outcome: { status: "failed", code: "conflict" } },
  });
  expect(await settings.settings(host.ownerId)).toContainEqual(
    expect.objectContaining({ pluginId, accountAccess: [] }),
  );
});

it("asks the person present when creating or widening a plugin's connection via plugins.connection.set, and never when narrowing, rebinding unchanged, or removing", async () => {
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
      resetPluginAccounts?: string[];
    } | null,
    present = false,
  ) => {
    const command = {
      type: "plugins.connection.set",
      pluginId,
      idempotencyKey: randomUUID(),
      connection,
    };
    return home.dispatch(command, present ? { proofFor: command } : {});
  };

  // Creating a connection asks; without presence nothing is written.
  expect(await set({ grant: tasksOnly, accessMode: "approval-required" })).toMatchObject({
    ok: false,
    error: { code: "forbidden", reason: presenceRequiredReason },
  });
  expect(await home.liveBinding(pluginId)).toBeUndefined();
  expect(await set({ grant: tasksOnly, accessMode: "approval-required" }, true)).toMatchObject({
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

  // Raising mode asks; without presence the mode stays unchanged.
  expect(await set({ grant: tasksOnly, accessMode: "full-access" })).toMatchObject({
    ok: false,
    error: { code: "forbidden", reason: presenceRequiredReason },
  });
  expect(await home.liveBinding(pluginId)).toMatchObject({ accessMode: "approval-required" });
  expect(await set({ grant: tasksOnly, accessMode: "full-access" }, true)).toMatchObject({
    ok: true,
  });
  expect(await home.liveBinding(pluginId)).toMatchObject({ accessMode: "full-access" });

  // Widening grant asks; without presence the grant stays unchanged.
  expect(await set({ grant: everything, accessMode: "full-access" })).toMatchObject({
    ok: false,
    error: { code: "forbidden", reason: presenceRequiredReason },
  });
  expect(await home.liveBinding(pluginId)).toMatchObject({ grant: tasksOnly });
  expect(await set({ grant: everything, accessMode: "full-access" }, true)).toMatchObject({
    ok: true,
  });
  expect(await home.liveBinding(pluginId)).toMatchObject({
    grant: everything,
    accessMode: "full-access",
  });

  // An older client restating a plugin must not accidentally restore all accounts.
  const edit = { grant: legacyCalendar, accessMode: "full-access" as const };
  expect(await set({ ...edit, grant: limitedCalendar })).toMatchObject({ ok: true });
  expect(await set(edit)).toMatchObject({ ok: true });
  expect((await home.liveBinding(pluginId))?.grant).toEqual(limitedCalendar);
  const reset = { ...edit, resetPluginAccounts: ["calendar"] };
  expect(await set(reset)).toMatchObject({ ok: false, error: { reason: presenceRequiredReason } });
  expect(await set(reset, true)).toMatchObject({ ok: true });
  expect((await home.liveBinding(pluginId))?.grant).toEqual(legacyCalendar);

  // Narrowing grant, lowering mode, and removing never ask.
  expect(await set({ grant: tasksOnly, accessMode: "full-access" })).toMatchObject({ ok: true });
  expect(await set({ grant: tasksOnly, accessMode: "approval-required" })).toMatchObject({
    ok: true,
  });
  expect(await set(null)).toMatchObject({ ok: true });
  expect(await home.liveBinding(pluginId)).toBeUndefined();
});

it.for(["pages", "sandbox"] as const)(
  "asks the person present when plugins.publish (%s) creates or widens a connection, and never when narrowing, unchanged, removing, or omitting",
  { timeout: 240_000 },
  async (kind) => {
    const parts = kind === "pages" ? { pages: { path: "site" } } : { sandbox: { path: "plain" } };
    const name = `Publish presence ${kind}`;
    const publish = (
      input: {
        readonly pluginId?: string;
        readonly connection?: { grant: AgentGrant; accessMode: ThreadAccessMode } | null;
      },
      present = false,
    ) => {
      const command = {
        type: "plugins.publish",
        name,
        idempotencyKey: randomUUID(),
        parts,
        ...(input.pluginId ? { pluginId: input.pluginId } : {}),
        ...(input.connection !== undefined ? { connection: input.connection } : {}),
      };
      return home.dispatch(command, present ? { proofFor: command } : {});
    };

    // Creating a new plugin with a connection asks; refusing writes no plugin row or binding.
    expect(
      await publish({ connection: { grant: tasksOnly, accessMode: "approval-required" } }),
    ).toMatchObject({
      ok: false,
      error: { code: "forbidden", reason: presenceRequiredReason },
    });
    expect(
      await home.db.selectFrom("plugins").select("id").where("name", "=", name).execute(),
    ).toEqual([]);

    const created = await publish(
      { connection: { grant: tasksOnly, accessMode: "approval-required" } },
      true,
    );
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

    // Raising mode asks; refusing keeps version 3 and mode `approval-required`.
    expect(
      await publish({ pluginId, connection: { grant: tasksOnly, accessMode: "full-access" } }),
    ).toMatchObject({
      ok: false,
      error: { code: "forbidden", reason: presenceRequiredReason },
    });
    expect(await home.liveBinding(pluginId)).toMatchObject({
      accessMode: "approval-required",
      pluginVersion: 3,
    });
    expect(
      await publish(
        { pluginId, connection: { grant: tasksOnly, accessMode: "full-access" } },
        true,
      ),
    ).toMatchObject({ ok: true, data: { pluginId, version: 4 } });

    // Widening grant asks; refusing keeps version 4 and grant `tasksOnly`.
    expect(
      await publish({ pluginId, connection: { grant: everything, accessMode: "full-access" } }),
    ).toMatchObject({
      ok: false,
      error: { code: "forbidden", reason: presenceRequiredReason },
    });
    expect(await home.liveBinding(pluginId)).toMatchObject({
      grant: tasksOnly,
      pluginVersion: 4,
    });
    expect(
      await publish(
        { pluginId, connection: { grant: everything, accessMode: "full-access" } },
        true,
      ),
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
    // Both the build preflight and the commit must retain an omitted selection.
    expect(
      await publish({ pluginId, connection: { grant: limitedCalendar, accessMode: "auto" } }, true),
    ).toMatchObject({ ok: true });
    expect(
      await publish({ pluginId, connection: { grant: legacyCalendar, accessMode: "auto" } }),
    ).toMatchObject({ ok: true });
    expect((await home.liveBinding(pluginId))?.grant).toEqual(limitedCalendar);
    expect(await publish({ pluginId, connection: null })).toMatchObject({
      ok: true,
      data: { pluginId, version: 9 },
    });
    expect(await home.liveBinding(pluginId)).toBeUndefined();
  },
);

it("lets a Full-access agent bind within its grant without ask or presence, refuses beyond its grant, and asks presence on approval of a lower-mode proposal before leaving pending", async (test) => {
  const { host, db } = home;

  // 1. Full-access agent delegating within its own grant: runs `now`, no ask, no presence.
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

  // 2. Agent attempting to delegate beyond its own grant: `not_found`, as today.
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
    error: { code: "not_found", message: "That item is unavailable.", next: null },
  });

  // 3. Agent below Full access (`approval-required`): gets `pending` (mode ask), then approval asks presence.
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

  // Approving without presence is refused and leaves the Request `pending`.
  expect(
    await home.dispatch({
      type: "request.command.approve",
      requestId,
      expectedRevision: revision,
      idempotencyKey: randomUUID(),
    }),
  ).toMatchObject({
    ok: false,
    error: { code: "forbidden", reason: presenceRequiredReason },
  });
  expect((await host.store.requests.get(requestId as never))?.status).toBe("pending");
  expect(
    await db
      .selectFrom("plugins")
      .select("id")
      .where("name", "=", "Supervised bound plugin")
      .execute(),
  ).toEqual([]);

  // Approving with a presence proof over the proposed command succeeds.
  const approvedPublish = await home.dispatch(
    {
      type: "request.command.approve",
      requestId,
      expectedRevision: revision,
      idempotencyKey: randomUUID(),
    },
    { proofFor: proposedPublishCommand },
  );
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

  // Approving a widening `plugins.connection.set` proposal also requires presence before leaving `pending`.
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
  expect(
    await home.dispatch({
      type: "request.command.approve",
      requestId: widenReqId,
      expectedRevision: widenRev,
      idempotencyKey: randomUUID(),
    }),
  ).toMatchObject({
    ok: false,
    error: { code: "forbidden", reason: presenceRequiredReason },
  });
  expect((await host.store.requests.get(widenReqId as never))?.status).toBe("pending");
  expect(await home.liveBinding(supervisedPlugin.id)).toMatchObject({ grant: tasksOnly });
  expect(
    await home.dispatch(
      {
        type: "request.command.approve",
        requestId: widenReqId,
        expectedRevision: widenRev,
        idempotencyKey: randomUUID(),
      },
      { proofFor: proposedWiden },
    ),
  ).toMatchObject({ ok: true, data: { outcome: { status: "done" } } });
  expect(await home.liveBinding(supervisedPlugin.id)).toMatchObject({ grant: everything });

  // Approving a `plugins.publish` without `connection` (or with `connection: null`) asks no presence.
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
  "refuses a sandbox publish across IPC that widens without presence confirmation, and catches a concurrent narrowing during the build",
  { timeout: 240_000 },
  async () => {
    const { host, db } = home;

    // 1. Direct engine install with a widening binding and neither `presence-confirmed` nor a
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
        source: { origin: "files" },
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
      ).rejects.toMatchObject({ code: "forbidden", reason: presenceRequiredReason });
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

    // 2. Concurrent narrowing during a sandbox build: the publish initially narrowed (so no
    // presence was asked before the build), then a concurrent narrowing lowered mode to
    // `approval-required`; under the engine's commit lock, the publish now raises mode without
    // `presenceConfirmed` and is refused with `presence-required`, leaving the narrowed row intact.
    const raceName = "Raced sandbox binding";
    const seedCommand = {
      type: "plugins.publish",
      name: raceName,
      idempotencyKey: randomUUID(),
      parts: { sandbox: { path: "plain" } },
      connection: { grant: everything, accessMode: "full-access" as const },
    };
    const seeded = await home.dispatch(seedCommand, { proofFor: seedCommand });
    expect(seeded).toMatchObject({ ok: true });
    if (!seeded.ok) throw new Error(seeded.error.message);
    const pluginId = seeded.data.pluginId as string;

    const inBuild = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const install = host.runtime.plugins.install.bind(host.runtime.plugins);
    vi.spyOn(host.runtime.plugins, "install").mockImplementationOnce(async (...args) => {
      inBuild.resolve();
      await release.promise;
      return install(...args);
    });

    // Starts while the binding is `everything` / `full-access`: requesting `tasksOnly` / `full-access`
    // initially narrows, so no presence is asked up front (`presenceConfirmed: false`).
    const racing = home.dispatch({
      type: "plugins.publish",
      pluginId,
      name: raceName,
      idempotencyKey: randomUUID(),
      parts: { sandbox: { path: "plain" } },
      connection: { grant: tasksOnly, accessMode: "full-access" },
    });
    try {
      await inBuild.promise;
      // Concurrently narrow the plugin's live connection via `connection.update` (no presence needed).
      const before = await home.liveBinding(pluginId);
      expect(before).toBeDefined();
      expect(
        await home.dispatch({
          type: "connection.update",
          connectionId: before!.id,
          expectedRevision: 1,
          grant: tasksOnly,
          accessMode: "approval-required",
          idempotencyKey: randomUUID(),
        }),
      ).toMatchObject({ ok: true });
      release.resolve();
      expect(await racing).toMatchObject({
        ok: false,
        error: { code: "forbidden", reason: presenceRequiredReason },
      });
      // Version 1 and the concurrently narrowed `approval-required` binding stayed intact.
      expect(await home.liveBinding(pluginId)).toMatchObject({
        grant: tasksOnly,
        accessMode: "approval-required",
        pluginVersion: 1,
      });
      expect(
        await db
          .selectFrom("pluginVersions")
          .select("version")
          .where("pluginId", "=", pluginId)
          .execute(),
      ).toEqual([{ version: 1 }]);
    } finally {
      release.resolve();
    }
  },
);

it("asks presence when the person re-parents a narrowed agent's binding to none, even with unchanged stored values", async () => {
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

    // 2. Narrow the connected agent to `tasksOnly` (no presence needed).
    expect(
      await home.dispatch({
        type: "connection.update",
        connectionId: agent.id,
        expectedRevision: 1,
        grant: tasksOnly,
        idempotencyKey: randomUUID(),
      }),
    ).toMatchObject({ ok: true });

    // 3. The person re-sets the EXACT same stored `{scope:"everything"}` at `full-access` with no
    // proof of presence: refused because dropping the parent restores `everything` and survives
    // the agent's Disconnect.
    const reparentCommand = {
      type: "plugins.connection.set",
      pluginId: row.id,
      idempotencyKey: randomUUID(),
      connection: { grant: everything, accessMode: "full-access" as const },
    };
    expect(await home.dispatch(reparentCommand)).toMatchObject({
      ok: false,
      error: { code: "forbidden", reason: presenceRequiredReason },
    });
    expect(await home.liveBinding(row.id)).toMatchObject({
      grant: everything,
      accessMode: "full-access",
      parentConnectionId: agent.id,
    });

    // Even re-setting to `tasksOnly` (matching the narrowed parent's effective grant) without
    // presence is refused because it drops the parent (`agent.id` -> `null`).
    expect(
      await home.dispatch({
        type: "plugins.connection.set",
        pluginId: row.id,
        idempotencyKey: randomUUID(),
        connection: { grant: tasksOnly, accessMode: "full-access" },
      }),
    ).toMatchObject({
      ok: false,
      error: { code: "forbidden", reason: presenceRequiredReason },
    });
    expect(await home.liveBinding(row.id)).toMatchObject({ parentConnectionId: agent.id });

    // 4. With proof of presence, the person's re-set succeeds, drops the parent, and survives
    // disconnecting the agent.
    expect(await home.dispatch(reparentCommand, { proofFor: reparentCommand })).toMatchObject({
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
  "asks presence when a connectionless Run or automation creates or widens a plugin connection, while allowing narrowing, removal, and connectionless publish",
  { timeout: 240_000 },
  async () => {
    const { host, db } = home;
    const machine = await connectCallerMachine(host, {
      name: "Presence caller machine",
      token: host.hostingRunnerEnrollmentToken,
      automations: true,
    });
    const clients: Client[] = [];
    const mcp = async (bearer: string) => {
      const client = new Client({ name: "presence-caller", version: "1" });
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
      const createdThread = (await testRpcData(
        host.origin,
        "commands.dispatch",
        {
          type: "thread.create",
          environmentId: machine.environmentId,
          harnessInstanceId: machine.harnessInstanceId,
          idempotencyKey: randomUUID(),
          modelSelection: {
            modelId: "gpt-5.6-sol",
            options: { effort: "low" },
            providerId: "openai",
          },
          title: "Person full-access Run",
          accessMode: "full-access",
        } as never,
        { headers: host.ownerHeaders },
      )) as { thread: { id: ThreadId } };
      const run = await dispatchCallerRun(host, machine, {
        key: `presence-run-${randomUUID().slice(0, 8)}`,
        title: "Person full-access Run",
        threadId: createdThread.thread.id,
      });
      const runClient = await mcp(run.toolsToken);

      // `opensteer_commands` shows both commands as "now or ask", not "ask in person".
      for (const type of ["plugins.publish", "plugins.connection.set"] as const) {
        expect(
          (await callTool(runClient, "opensteer_commands", { type })).structuredContent,
        ).toMatchObject({
          type,
          answer: "now or ask",
        });
      }

      // 1. Publishing without `connection` runs now with no ask and no presence.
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

      // 2. Creating a plugin's connection via `plugins.connection.set` gets ask/presence at the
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
        reason: "presence",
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

      // Approving without presence is refused and the Request stays `pending`.
      const setRev = (await host.store.requests.revision(setReqId))!;
      expect(
        await home.dispatch({
          type: "request.command.approve",
          requestId: setReqId,
          expectedRevision: setRev,
          idempotencyKey: randomUUID(),
        }),
      ).toMatchObject({ ok: false, error: { code: "forbidden", reason: presenceRequiredReason } });
      expect((await host.store.requests.get(setReqId))?.status).toBe("pending");
      expect(await home.liveBinding(plainPlugin.id)).toBeUndefined();

      // Approving with presence creates the unparented binding.
      expect(
        await home.dispatch(
          {
            type: "request.command.approve",
            requestId: setReqId,
            expectedRevision: setRev,
            idempotencyKey: randomUUID(),
          },
          { proofFor: { ...createCmd, idempotencyKey: `command-request:${setReqId}` } },
        ),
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

      // 3. Narrowing, rebinding unchanged, and removing (`null`) all run with no ask and no presence.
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

      // 4. Creating a connection via `plugins.publish` also gets ask/presence and writes nothing.
      const publishWithConn = {
        type: "plugins.publish" as const,
        name: "Run bound publish",
        idempotencyKey: randomUUID(),
        parts: { pages: { path: "site" } },
        connection: { grant: everything, accessMode: "full-access" as const },
      };
      expect(await dispatchCommand(runCaller, publishWithConn, door)).toEqual({
        status: "ask",
        reason: "presence",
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
      const seededRace = await home.dispatch(raceSeed, { proofFor: raceSeed });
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
            name: "Presence automation",
            source: {
              kind: "schedule",
              schedule: { kind: "cron", expression: "0 0 1 1 *", timezone: "UTC" },
            },
            script: { interpreter: null, text: "console.log('presence automation')" },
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

      // Automation creating a plugin connection gets ask/presence and writes nothing.
      const autoSetCmd = {
        type: "plugins.connection.set" as const,
        pluginId: plainPlugin.id,
        idempotencyKey: randomUUID(),
        connection: { grant: everything, accessMode: "full-access" as const },
      };
      expect(await dispatchCommand(firingCaller, autoSetCmd, door)).toEqual({
        status: "ask",
        reason: "presence",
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

      // Approving with presence creates it; then the automation narrows and removes with no ask.
      const autoRev = (await host.store.requests.revision(autoReqId))!;
      expect(
        await home.dispatch(
          {
            type: "request.command.approve",
            requestId: autoReqId,
            expectedRevision: autoRev,
            idempotencyKey: randomUUID(),
          },
          { proofFor: { ...autoSetCmd, idempotencyKey: `command-request:${autoReqId}` } },
        ),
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
