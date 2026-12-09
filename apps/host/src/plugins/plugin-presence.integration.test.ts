import { generateKeyPairSync, randomUUID, type KeyObject } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  encodePresenceProof,
  presenceHeader,
  presenceInputDigest,
  presenceRequiredReason,
  type AgentGrant,
  type ThreadAccessMode,
} from "@opensteer/core";
import { PluginStore } from "@opensteer/database";
import { createPresenceSignature } from "@opensteer/runner-auth";
import { sql } from "kysely";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { z } from "zod";
import { connectAgent } from "../runtime/connected-agent.test-support.js";
import { testRpcRequest } from "../server/test-host-api-request.js";
import { hostError } from "./parts/sandbox-part.js";
import {
  pluginFixture,
  runnerHome,
  type FixtureOwner,
} from "./parts/server-runner.test-support.js";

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

  // Bind the owner's session to this Home's self device with a key this test controls.
  const { database } = home.host.store;
  const self = await database
    .selectFrom("deviceDrivers")
    .innerJoin("runners", "runners.id", "deviceDrivers.runnerId")
    .select(["deviceDrivers.deviceId", "deviceDrivers.runnerId"])
    .where("deviceDrivers.role", "=", "self")
    .where("deviceDrivers.detachedAt", "is", null)
    .executeTakeFirstOrThrow();
  const keys = generateKeyPairSync("ed25519");
  await database
    .updateTable("runners")
    .set({ publicKeyPem: keys.publicKey.export({ format: "pem", type: "spki" }).toString() })
    .where("id", "=", self.runnerId)
    .execute();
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
    if (options.proofFor) headers[presenceHeader] = signProof(keys.privateKey, options.proofFor);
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
    connection: { grant: AgentGrant; accessMode: ThreadAccessMode } | null,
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
    expect(await publish({ pluginId, connection: null })).toMatchObject({
      ok: true,
      data: { pluginId, version: 7 },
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
  "refuses a sandbox publish across IPC that widens without presenceConfirmed, and catches a concurrent narrowing during the build",
  { timeout: 240_000 },
  async () => {
    const { host, db } = home;

    // 1. Direct engine install with a widening binding and no `presenceConfirmed` flag: refused, nothing written.
    const unconfirmedName = "Unconfirmed sandbox commit";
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
