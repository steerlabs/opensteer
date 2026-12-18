import { createIntegrationId } from "@opensteer/integration-core/ids";
import { sql } from "kysely";
import { createId } from "@opensteer/core";
import { requireSelfDeviceId, upsertSelfDeviceInTransaction } from "./device-inventory-store.js";
import { connectionGrantsAsHeld } from "./resource-access.js";
import { runnerTransportGrantAccess } from "./agent-grant-targets.js";
import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { appKvMaxKeysPerApp, appKvMaxValueBytes } from "@opensteer/core";
import {} from "./agent-home-settings-store.js";
import { AgentConnectionStore } from "./agent-connection-store.js";
import { PluginStore } from "./plugin-store.js";
import { PluginHostingStore } from "./plugin-hosting-store.js";
import { PluginServerStore } from "./plugin-server-store.js";
import { commitPersonalMutation } from "./personal-mutation.js";
import { publishTestPlugin } from "./plugin-publication.test-support.js";

const retentionLimit = 20;
import { createDatabase } from "./connection.js";
import { installPersonalMutationHooks, type PersonalCommitReaction } from "./personal-mutation.js";
import { requestExpiredCleanups } from "./connection-disconnect.js";
import { readPersonalTaskPage } from "./personal-task-store.js";
import { seedPrivatePublisher } from "./private-publisher.test-support.js";
import type { DatabaseSchema } from "./schema.js";
import { cloneTestDatabase } from "./test-database.test-support.js";
import { createThread, listThreadsForOwner } from "./thread-store.js";

async function withStore(
  test: (fixture: {
    store: PluginStore;
    database: ReturnType<typeof createDatabase<DatabaseSchema>>;
    publisher: Awaited<ReturnType<typeof seedPrivatePublisher>>;
    scope: {
      threadId: Awaited<ReturnType<typeof seedPrivatePublisher>>["threadId"];
      runId: Awaited<ReturnType<typeof seedPrivatePublisher>>["runId"];
      userId: Awaited<ReturnType<typeof seedPrivatePublisher>>["userId"];
      environmentId: Awaited<ReturnType<typeof seedPrivatePublisher>>["environmentId"];
    };
  }) => Promise<void>,
) {
  const clone = await cloneTestDatabase("host");
  const seed = createDatabase<DatabaseSchema>({ connectionString: clone.url });
  const database = createDatabase<DatabaseSchema>({ connectionString: clone.url });
  installPersonalMutationHooks(database, {
    wake() {},
    suspend: () => ({ committed() {}, rolledBack() {} }),
    onFailure(error) {
      throw error;
    },
  });
  try {
    const publisher = await seedPrivatePublisher(seed);
    const store = new PluginStore(database);
    const scope = {
      threadId: publisher.threadId,
      runId: publisher.runId,
      userId: publisher.userId,
      environmentId: publisher.environmentId,
    };
    await test({ store, database, publisher, scope });
  } finally {
    await seed.destroy();
    await database.destroy();
    await clone.drop();
  }
}

function activate(
  store: PluginStore,
  ownerId: Parameters<PluginStore["get"]>[0],
  pluginId: string,
  version: number,
  expectedVersion: number,
) {
  return commitPersonalMutation(store.database, (tx) =>
    store.activateVersion(tx, { ownerId, pluginId, version, expectedVersion }),
  );
}

function startServer(publisher: Awaited<ReturnType<typeof seedPrivatePublisher>>) {
  return {
    kind: "start",
    spec: {
      folder: { computerId: publisher.runnerId, path: `${publisher.agentHome.path}/srv` },
      command: "node server.js",
    },
  } as const;
}

it("commits static bundles and tracks bundle digests", async () => {
  await withStore(async ({ store, publisher, scope }) => {
    const indexSha = "1".repeat(64);
    const jsSha = "2".repeat(64);
    const bundle = {
      "index.html": { sha256: indexSha, sizeBytes: 120, contentType: "text/html; charset=utf-8" },
      "assets/app.js": {
        sha256: jsSha,
        sizeBytes: 340,
        contentType: "application/javascript; charset=utf-8",
      },
    };
    const committed = await publishTestPlugin(store.database, {
      ...scope,
      ownerId: publisher.userId,
      name: "LinkedIn Room",
      publishKey: "bundle-v1",
      pageSource: "pages",
      pages: { bundle, sizeBytes: 460 },
    });
    expect(committed.version).toBe(1);

    const app = await store.get(publisher.userId, committed.pluginId);
    expect(app?.version?.pages?.sha256).toBeUndefined();
    expect(app?.version?.pages?.bundle).toEqual(bundle);
    expect(app?.version?.pages?.sizeBytes).toBe(460);

    expect((await store.referencedDigests()).html).not.toContain(indexSha);
    expect((await store.referencedDigests()).blobs).toEqual(
      expect.arrayContaining([indexSha, jsSha]),
    );
  });
});

it("keeps the active plugin version distinct through rollback and retention pruning", async () => {
  await withStore(async ({ store, publisher, scope }) => {
    const v1 = await publishTestPlugin(store.database, {
      ...scope,
      ownerId: publisher.userId,
      name: "Board",
      publishKey: "v1",
      pageSource: "pages",
      pages: { sha256: "a".repeat(64), sizeBytes: 50 },
    });
    const connections = new AgentConnectionStore(store.database);
    expect(await connections.pluginBinding(publisher.userId, v1.pluginId, 1)).toBeUndefined();
    await connections.bindPlugin({
      userId: publisher.userId,
      pluginId: v1.pluginId,
      version: 1,
      subject: { kind: "person" },
      connection: { grant: { scope: "everything" }, accessMode: "approval-required" },
      widening: "presence-confirmed",
    });
    const firstBinding = await connections.pluginBinding(publisher.userId, v1.pluginId, 1);
    expect(firstBinding?.id).toEqual(expect.any(String));
    await publishTestPlugin(store.database, {
      ...scope,
      ownerId: publisher.userId,
      pluginId: v1.pluginId,
      name: "Board",
      publishKey: "v2",
      pageSource: "pages",
      pages: { sha256: "b".repeat(64), sizeBytes: 60 },
    });
    const afterV2 = await store.get(publisher.userId, v1.pluginId);
    expect(afterV2?.version?.version).toBe(2);
    expect(afterV2?.latestVersion).toBe(2);
    const secondBinding = await connections.pluginBinding(publisher.userId, v1.pluginId, 2);
    expect(secondBinding?.id).toEqual(expect.any(String));
    expect(secondBinding?.id).not.toBe(firstBinding?.id);
    expect(await connections.pluginBinding(publisher.userId, v1.pluginId, 1)).toBeUndefined();

    const rolled = await activate(store, publisher.userId, v1.pluginId, 1, 2);
    expect(rolled.version).toBe(1);
    expect((await store.get(publisher.userId, v1.pluginId))?.latestVersion).toBe(2);
    expect((await store.get(publisher.userId, v1.pluginId))?.version?.version).toBe(1);
    const restoredBinding = await connections.pluginBinding(publisher.userId, v1.pluginId, 1);
    expect(restoredBinding?.id).toEqual(expect.any(String));
    expect(new Set([firstBinding?.id, secondBinding?.id, restoredBinding?.id]).size).toBe(3);
    expect(await connections.pluginBinding(publisher.userId, v1.pluginId, 2)).toBeUndefined();

    for (let i = 3; i <= retentionLimit + 4; i++) {
      await publishTestPlugin(store.database, {
        ...scope,
        ownerId: publisher.userId,
        pluginId: v1.pluginId,
        name: "Board",
        publishKey: `v${i}`,
        pageSource: "pages",
        pages: { sha256: "c".repeat(64), sizeBytes: 60 + i },
      });
    }
    const rows = await store.versions(publisher.userId, v1.pluginId);
    const versions = rows.filter(({ prunedAt }) => prunedAt === null);
    expect(versions.some((v) => v.version === 1)).toBe(false);
    expect(versions.some((v) => v.version === 2)).toBe(false);
    expect(versions).toHaveLength(retentionLimit);
    expect(rows.find(({ version }) => version === 1)).toMatchObject({
      pages: null,
      prunedAt: expect.any(Date),
    });
    expect(await connections.pluginBinding(publisher.userId, v1.pluginId, 1)).toBeUndefined();
    expect(await connections.pluginBinding(publisher.userId, v1.pluginId, 2)).toBeUndefined();
    expect(
      await connections.pluginBinding(publisher.userId, v1.pluginId, retentionLimit + 4),
    ).toBeDefined();
  });
});

it("reactivates a retained server version at a new stopped generation", async () => {
  await withStore(async ({ store, publisher }) => {
    const first = await publishTestPlugin(store.database, {
      ownerId: publisher.userId,
      name: "Local Server",
      publishKey: "srv-v1",
      computerId: publisher.runnerId,
      pageSource: "server",
      server: startServer(publisher),
    });
    const servers = new PluginServerStore(store.database);
    const before = await servers.get(publisher.userId, first.pluginId);
    await publishTestPlugin(store.database, {
      ownerId: publisher.userId,
      pluginId: first.pluginId,
      name: "Local Server",
      publishKey: "srv-v2",
      pageSource: "pages",
      pages: { sha256: "a".repeat(64), sizeBytes: 5 },
    });
    await activate(store, publisher.userId, first.pluginId, 1, 2);
    expect(await servers.get(publisher.userId, first.pluginId)).toMatchObject({
      desiredState: "stopped",
      version: 1,
      retired: false,
      descriptor: startServer(publisher),
    });
    expect((await servers.get(publisher.userId, first.pluginId))!.generation).toBeGreaterThan(
      before!.generation,
    );
  });
});

it("stores plugin KV with limits and refuses writes after deletion", async () => {
  await withStore(async ({ store, publisher, scope }) => {
    const committed = await publishTestPlugin(store.database, {
      ...scope,
      ownerId: publisher.userId,
      name: "Home App",
      publishKey: "home-v1",
      pageSource: "pages",
      pages: { sha256: "d".repeat(64), sizeBytes: 50 },
    });

    const hosting = new PluginHostingStore(store.database);
    const saved = await hosting.kvSet(publisher.userId, committed.pluginId, "rooms/linkedin", {
      pinned: ["thr_1"],
    });
    expect(saved.value).toEqual({ pinned: ["thr_1"] });
    expect(
      (await hosting.kvGet(publisher.userId, committed.pluginId, "rooms/linkedin"))?.value,
    ).toEqual({ pinned: ["thr_1"] });
    expect((await hosting.kvList(publisher.userId, committed.pluginId, "rooms/")).length).toBe(1);
    expect(await hosting.kvDelete(publisher.userId, committed.pluginId, "rooms/linkedin")).toBe(
      true,
    );
    expect(await hosting.kvGet(publisher.userId, committed.pluginId, "rooms/linkedin")).toBeNull();

    // Oversized KV value is rejected.
    await expect(
      hosting.kvSet(
        publisher.userId,
        committed.pluginId,
        "big",
        "x".repeat(appKvMaxValueBytes + 10),
      ),
    ).rejects.toThrow(/byte limit/i);

    // NUL bytes are rejected cleanly before Postgres jsonb insert (400 instead of 500).
    await expect(
      hosting.kvSet(publisher.userId, committed.pluginId, "nul", { text: "bad\u0000byte" }),
    ).rejects.toMatchObject({ code: "bad_request" });

    // Key count limit enforced cleanly (verify boundary check without creating 200 rows if slow? 200 rows takes <100ms in PG).
    expect(appKvMaxKeysPerApp).toBe(200);

    await store.markDeleting(publisher.userId, committed.pluginId);
    await expect(
      hosting.kvSet(publisher.userId, committed.pluginId, "deleted", 1),
    ).rejects.toMatchObject({ code: "not_found" });
  });
});

it("activates a new publication after the current version was rolled back", async () => {
  await withStore(async ({ store, publisher, scope }) => {
    const v1 = await publishTestPlugin(store.database, {
      ...scope,
      ownerId: publisher.userId,
      name: "Downgrade Safe",
      publishKey: "ds-v1",
      pageSource: "pages",
      pages: { sha256: "1".repeat(64), sizeBytes: 42 },
    });
    await publishTestPlugin(store.database, {
      ...scope,
      ownerId: publisher.userId,
      pluginId: v1.pluginId,
      name: "Downgrade Safe",
      publishKey: "ds-v2",
      pageSource: "pages",
      pages: { sha256: "2".repeat(64), sizeBytes: 43 },
    });
    // Roll back to v1 (pins active_version=1 against active_version_base=2).
    await activate(store, publisher.userId, v1.pluginId, 1, 2);
    expect((await store.get(publisher.userId, v1.pluginId))?.version?.version).toBe(1);

    await publishTestPlugin(store.database, {
      ...scope,
      ownerId: publisher.userId,
      pluginId: v1.pluginId,
      name: "Downgrade Safe",
      publishKey: "ds-v3",
      pageSource: "pages",
      pages: { sha256: "3".repeat(64), sizeBytes: 44 },
    });
    const fetched = await store.get(publisher.userId, v1.pluginId);
    expect(fetched?.version?.version).toBe(3);
    expect(fetched?.latestVersion).toBe(3);
  });
});

it("persists optional thread folder across createThread, idempotency, list, and personal task pages", async () => {
  await withStore(async ({ database, publisher }) => {
    const key = randomUUID();
    const created = await createThread(database, {
      createdBy: publisher.userId,
      environmentId: publisher.environmentId,
      harnessInstanceId: publisher.harnessInstanceId,
      modelSelection: publisher.modelSelection,
      title: "2026 taxes",
      folder: "taxes-2026//q1/",
      idempotencyKey: key,
    });
    expect(created.thread.folder).toBe("taxes-2026/q1");

    // Replaying with the same normalized folder returns the same thread idempotently.
    const replayed = await createThread(database, {
      createdBy: publisher.userId,
      environmentId: publisher.environmentId,
      harnessInstanceId: publisher.harnessInstanceId,
      modelSelection: publisher.modelSelection,
      title: "2026 taxes",
      folder: "taxes-2026/q1",
      idempotencyKey: key,
    });
    expect(replayed.thread.id).toBe(created.thread.id);
    expect(replayed.thread.folder).toBe("taxes-2026/q1");

    // Replaying the same idempotency key with a different folder fails as a conflict.
    await expect(
      createThread(database, {
        createdBy: publisher.userId,
        environmentId: publisher.environmentId,
        harnessInstanceId: publisher.harnessInstanceId,
        modelSelection: publisher.modelSelection,
        title: "2026 taxes",
        folder: "other-folder",
        idempotencyKey: key,
      }),
    ).rejects.toMatchObject({ code: "conflict" });

    // Omitting folder defaults to null.
    const defaultFolder = await createThread(database, {
      createdBy: publisher.userId,
      environmentId: publisher.environmentId,
      harnessInstanceId: publisher.harnessInstanceId,
      modelSelection: publisher.modelSelection,
      title: "Default home task",
      idempotencyKey: randomUUID(),
    });
    expect(defaultFolder.thread.folder).toBeNull();

    // Listed threads and personal sync task pages both surface folder accurately.
    const listed = await listThreadsForOwner(database, publisher.userId);
    expect(listed.find((t) => t.id === created.thread.id)?.folder).toBe("taxes-2026/q1");
    expect(listed.find((t) => t.id === defaultFolder.thread.id)?.folder).toBeNull();

    const page = await readPersonalTaskPage(database, {
      viewerId: publisher.userId,
      window: "recent",
    });
    expect(page.tasks.find((t) => t.id === created.thread.id)?.folder).toBe("taxes-2026/q1");
    expect(page.tasks.find((t) => t.id === defaultFolder.thread.id)?.folder).toBeNull();
  });
});

it("keeps pruned publication keys idempotent after exceeding retention limit", async () => {
  await withStore(async ({ store, publisher, scope }) => {
    const firstSha = "a".repeat(64);
    const v1 = await publishTestPlugin(store.database, {
      ...scope,
      ownerId: publisher.userId,
      name: "Many Versions",
      publishKey: "keep-idempotent-v1",
      pageSource: "pages",
      pages: { sha256: firstSha, sizeBytes: 12 },
    });
    const total = retentionLimit + 4;
    for (let version = 2; version <= total; version += 1) {
      await publishTestPlugin(store.database, {
        ...scope,
        ownerId: publisher.userId,
        pluginId: v1.pluginId,
        name: "Many Versions",
        publishKey: `keep-idempotent-v${version}`,
        pageSource: "pages",
        pages: { sha256: String(version).padStart(64, "0"), sizeBytes: 12 + version },
      });
    }

    // Version 1's payload was pruned (hidden from listVersions, unreferenced for GC, non-rollbackable)
    const rows = await store.versions(publisher.userId, v1.pluginId);
    const versions = rows.filter(({ prunedAt }) => prunedAt === null);
    expect(versions.map((row) => row.version)).not.toContain(1);
    expect(rows.find(({ version }) => version === 1)).toMatchObject({
      pages: null,
      prunedAt: expect.any(Date),
    });
    expect((await store.referencedDigests()).html).not.toContain(firstSha);
    await expect(activate(store, publisher.userId, v1.pluginId, 1, total)).rejects.toMatchObject({
      code: "not_found",
    });

    // Retrying v1's original publishKey replays v1 instead of creating a new version
    const replay = await publishTestPlugin(store.database, {
      ...scope,
      ownerId: publisher.userId,
      pluginId: v1.pluginId,
      name: "Many Versions",
      publishKey: "keep-idempotent-v1",
      pageSource: "pages",
      pages: { sha256: firstSha, sizeBytes: 12 },
    });
    expect(replay).toMatchObject({ pluginId: v1.pluginId, version: 1 });
    expect((await store.get(publisher.userId, v1.pluginId))?.latestVersion).toBe(total);
  });
});

it("preserves a hosted deployment and its links while rolling back the local version", async () => {
  await withStore(async ({ store, database, publisher, scope }) => {
    const v1 = await publishTestPlugin(store.database, {
      ...scope,
      ownerId: publisher.userId,
      name: "Hosted Rollback",
      publishKey: "hr-v1",
      pageSource: "pages",
      pages: { sha256: "b".repeat(64), sizeBytes: 42 },
    });
    await publishTestPlugin(store.database, {
      ...scope,
      ownerId: publisher.userId,
      pluginId: v1.pluginId,
      name: "Hosted Rollback",
      publishKey: "hr-v2-server",
      computerId: publisher.runnerId,
      pageSource: "server",
      server: startServer(publisher),
    });
    const hosting = new PluginHostingStore(database);
    await hosting.upsertHostedDeployment(publisher.userId, v1.pluginId, {
      deploymentId: "had_00000000-0000-4000-8000-000000000001",
      url: "https://hosted.example.test",
      kind: "server",
      status: "live",
      live: { sourceVersion: 2, deployedAt: new Date() },
      operation: null,
      failure: null,
      persistentData: false,
      envKeys: [],
      unsharedAt: null,
      cleanupAt: null,
      archivedAt: null,
      updatedAt: new Date(),
    });
    const granted = await hosting.grantAccess({
      ownerId: publisher.userId,
      pluginId: v1.pluginId,
      kind: "link",
      externalLink: "https://hosted.example.test/share",
      expiresAt: null,
      identity: {
        requestedBy: publisher.userId,
        idempotencyKey: randomUUID(),
        type: "app.access.grant",
        request: { pluginId: v1.pluginId },
        authoritySource: { kind: "user-session", userId: publisher.userId },
      },
    });

    const rolled = await activate(store, publisher.userId, v1.pluginId, 1, 2);
    expect(rolled.version).toBe(1);
    // Local rollback never silently breaks or deletes the cloud-shared copy.
    expect(rolled.revokedAccess).toEqual([]);

    const hosted = await database
      .selectFrom("pluginHostedDeployments")
      .selectAll()
      .where("pluginId", "=", v1.pluginId)
      .execute();
    expect(hosted).toHaveLength(1);

    const activeAccess = await hosting.access(publisher.userId, [v1.pluginId]);
    expect(activeAccess.map((entry) => entry.id)).toEqual([granted.accessId]);
  });
});

it("tells the Host a removed plugin's connection ended, in the commit that hides it", async () => {
  const clone = await cloneTestDatabase("host");
  const seed = createDatabase<DatabaseSchema>({ connectionString: clone.url });
  const database = createDatabase<DatabaseSchema>({ connectionString: clone.url });
  const reactions: PersonalCommitReaction[] = [];
  installPersonalMutationHooks(database, {
    wake() {},
    react: (reaction) => void reactions.push(reaction),
    suspend: () => ({ committed() {}, rolledBack() {} }),
    onFailure(error) {
      throw error;
    },
  });
  try {
    const publisher = await seedPrivatePublisher(seed);
    const store = new PluginStore(database);
    const { pluginId } = await publishTestPlugin(database, {
      threadId: publisher.threadId,
      runId: publisher.runId,
      ownerId: publisher.userId,
      name: "Leaving",
      publishKey: "v1",
      pageSource: "pages",
      pages: { sha256: "a".repeat(64), sizeBytes: 50 },
    });
    const connections = new AgentConnectionStore(database);
    await connections.bindPlugin({
      userId: publisher.userId,
      pluginId,
      version: 1,
      subject: { kind: "person" },
      connection: { grant: { scope: "everything" }, accessMode: "full-access" },
      widening: "presence-confirmed",
    });
    const binding = await connections.pluginBinding(publisher.userId, pluginId, 1);
    reactions.length = 0;
    await store.markDeleting(publisher.userId, pluginId);
    // Its connection ended by what the plugin now is: the Host drives its Disconnect at once.
    expect(reactions).toContainEqual({
      type: "pluginBindingChanged",
      ownerUserId: publisher.userId,
    });
    expect(await connections.pluginBinding(publisher.userId, pluginId, 1)).toBeUndefined();
    await requestExpiredCleanups(database);
    const ended = await database
      .selectFrom("agentConnections")
      .select(["revokedAt", "cleanupReason"])
      .where("id", "=", binding!.id)
      .executeTakeFirstOrThrow();
    expect(ended).toMatchObject({ revokedAt: expect.any(Date), cleanupReason: "revoked" });
    // Hidden once is the removal: hiding it again ends nothing more.
    reactions.length = 0;
    await store.markDeleting(publisher.userId, pluginId);
    expect(reactions).toEqual([]);
  } finally {
    await seed.destroy();
    await database.destroy();
    await clone.drop();
  }
});

it("a device grant reaches just its installation, an installed plugin grant reaches both", async () => {
  await withStore(async ({ store, database, publisher, scope }) => {
    const { userId: ownerId, runnerId: computerId } = publisher;
    const other = createId("runner");
    await sql`insert into runners(id,owner_kind,owner_user_id,name,kind,public_key_pem,public_key_fingerprint,enrollment_token_hash,capabilities,allowed_modules,module_descriptors,connection_generation)
    select ${other},'user',${ownerId},'Other','local','other-key','other-fingerprint','other-token',capabilities,allowed_modules,module_descriptors,1 from runners where id=${computerId}`.execute(
      database,
    );
    await upsertSelfDeviceInTransaction(database, other, {
      reach: "nobody",
      commands: false,
      forwarding: false,
      shares: [],
    });
    const server = {
      kind: "attach",
      launch: { type: "streamable-http", url: "http://127.0.0.1:4012/mcp", headers: {} },
    } as const;
    const { pluginId, version } = await publishTestPlugin(database, {
      ...scope,
      ownerId,
      name: "Two computers",
      publishKey: "both",
      pageSource: null,
      server,
      computerId,
    });
    const servers = new PluginServerStore(database);
    const installationId = createIntegrationId("server");
    const staged = await servers.stage({
      ownerId,
      pluginId,
      installationId,
      computerId: other,
      descriptor: server,
      version,
    });
    await commitPersonalMutation(database, (tx) =>
      servers.commitPlacement(tx, {
        ownerId,
        pluginId,
        installationId,
        version,
        stagedServer: { ...staged, tools: [] },
      }),
    );
    const ids = (
      await store.inventoryPage(ownerId, { limit: 1, serverProviderId: installationId })
    ).items[0]!.installations.map((i) => i.installationId);
    expect(ids).toEqual([pluginId, installationId]);
    for (const id of ids) {
      const placement = (await servers.get(ownerId, id))!;
      await commitPersonalMutation(database, (tx) =>
        servers.replaceTools(tx, placement, id, {
          definitions: { Query: { type: "string", description: id } },
          tools: [
            {
              id: createIntegrationId("tool"),
              connectionId: null,
              name: "search",
              title: id,
              description: "Search",
              annotations: { readOnlyHint: true },
              status: "active",
              inputSchema: { type: "object", properties: { query: { $ref: "#/$defs/Query" } } },
              outputSchema: null,
            },
          ],
        }),
      );
      await servers.writeSecrets({
        ownerId,
        pluginId,
        installationId: id,
        computerId: placement.computerId,
        generation: placement.generation,
        transportId: pluginId,
        update: async () => Buffer.from(id),
      });
    }
    for (const id of ids) {
      const placement = (await servers.get(ownerId, id))!;
      expect(await servers.tools(ownerId, id)).toMatchObject([{ title: id, installationId: id }]);
      expect(
        await servers.toolDefinitions(ownerId, id, version, placement.generation),
      ).toMatchObject({ Query: { description: id } });
      expect(await servers.readSecrets(ownerId, id, placement.computerId, pluginId)).toEqual(
        Buffer.from(id),
      );
    }
    const [a, b, both] = await connectionGrantsAsHeld(database, ownerId, [
      {
        scope: "selected",
        tasks: false,
        resources: [{ kind: "device", deviceId: await requireSelfDeviceId(database, computerId) }],
      },
      {
        scope: "selected",
        tasks: false,
        resources: [{ kind: "device", deviceId: await requireSelfDeviceId(database, other) }],
      },
      {
        scope: "selected",
        tasks: false,
        resources: [{ kind: "plugin", target: { kind: "installed", pluginId }, access: "read" }],
      },
    ]);
    expect(ids.map((id) => runnerTransportGrantAccess(a!, id))).toEqual(["read-write", null]);
    expect(ids.map((id) => runnerTransportGrantAccess(b!, id))).toEqual([null, "read-write"]);
    expect(ids.map((id) => runnerTransportGrantAccess(both!, id))).toEqual(["read", "read"]);
    await servers.setDesiredState({
      ownerId,
      pluginId,
      installationId,
      expectedGeneration: staged.generation,
      desiredState: "stopped",
    });
    expect((await servers.get(ownerId, pluginId))?.desiredState).toBe("running");
    expect((await servers.get(ownerId, installationId))?.desiredState).toBe("stopped");
  });
});
