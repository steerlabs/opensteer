import { randomUUID } from "node:crypto";
import { AppIdSchema, type AppHostedDeploymentId } from "@opensteer/core";
import { createIntegrationId } from "@opensteer/integration-core/ids";
import { sql, type Kysely, type Selectable } from "kysely";
import { beforeEach, expect, it } from "vitest";
import { AppStore, appVersionRetentionLimit, type AppHostedRecord } from "./app-store.js";
import { createDatabase } from "./connection.js";
import { installPersonalMutationHooks } from "./personal-mutation.js";
import { PluginRegistryStore } from "./plugin-registry-store.js";
import { PluginStore } from "./plugin-store.js";
import { seedPrivatePublisher } from "./private-publisher.test-support.js";
import type { DatabaseSchema } from "./schema.js";
import { cloneTestDatabase } from "./test-database.test-support.js";

/** Stage 1 adapters project each legacy writer's commit into the registry, never stricter. */

const sha = "a".repeat(64);
const otherSha = "b".repeat(64);

let database: Kysely<DatabaseSchema>;
let p: Awaited<ReturnType<typeof seedPrivatePublisher>>;
let store: AppStore;
let registry: PluginRegistryStore;
let scope: {
  threadId: typeof p.threadId;
  runId: typeof p.runId;
  userId: typeof p.userId;
  environmentId: typeof p.environmentId;
};

beforeEach(async (context) => {
  const clone = await cloneTestDatabase("host");
  const seed = createDatabase<DatabaseSchema>({ connectionString: clone.url });
  database = createDatabase<DatabaseSchema>({ connectionString: clone.url });
  installPersonalMutationHooks(database, {
    wake() {},
    suspend: () => ({ committed() {}, rolledBack() {} }),
    onFailure(error) {
      throw error;
    },
  });
  context.onTestFinished(async () => {
    try {
      await seed.destroy();
      await database.destroy();
    } finally {
      await clone.drop();
    }
  });
  p = await seedPrivatePublisher(seed);
  store = new AppStore(database);
  registry = new PluginRegistryStore(database);
  scope = {
    threadId: p.threadId,
    runId: p.runId,
    userId: p.userId,
    environmentId: p.environmentId,
  };
});

const identity = (type: string) => {
  const key = randomUUID();
  return {
    requestedBy: p.userId,
    idempotencyKey: key,
    type,
    request: { key },
    authoritySource: { kind: "user-session" as const, userId: p.userId },
  };
};

/** The registry projection the legacy app rows imply, read from both sides. */
async function expectMirrored(
  appId: string,
  expectedKv?: readonly Selectable<DatabaseSchema["pluginKv"]>[],
) {
  const app = await database
    .selectFrom("apps")
    .selectAll()
    .where("id", "=", appId as never)
    .executeTakeFirst();
  const plugin = await database
    .selectFrom("pluginRegistryPlugins")
    .selectAll()
    .where("id", "=", appId)
    .executeTakeFirst();
  if (!app) {
    expect(plugin).toBeUndefined();
    // The ID map stays as a tombstone, so a receipt or grant never names a new plugin.
    expect(
      await database
        .selectFrom("pluginRegistryIds")
        .selectAll()
        .where("pluginId", "=", appId)
        .execute(),
    ).toEqual([{ kind: "app", legacyId: appId, pluginId: appId, packageId: null }]);
    return;
  }
  const versions = await database
    .selectFrom("appVersions")
    .selectAll()
    .where("appId", "=", appId)
    .orderBy("version")
    .execute();
  const resolved =
    app.activeVersionBase === app.latestVersion
      ? (app.activeVersion ?? app.latestVersion)
      : app.latestVersion;
  expect(plugin).toMatchObject({
    ownerId: app.ownerId,
    name: app.name,
    threadId: app.threadId,
    runId: app.runId,
    creationKey: app.creationKey,
    latestVersion: app.latestVersion,
    activeVersion: versions.some((version) => version.version === resolved) ? resolved : null,
    activeVersionBase: app.activeVersionBase,
    deleting: app.deleting,
    updatedAt: app.updatedAt,
  });
  expect(
    await database
      .selectFrom("pluginRegistryVersions")
      .select([
        "version",
        "pages",
        "server",
        "pageSource",
        "createdByRun",
        "publishKey",
        "prunedAt",
      ])
      .where("pluginId", "=", appId)
      .orderBy("version")
      .execute(),
  ).toEqual(
    versions.map((version) => ({
      version: version.version,
      pages: version.bundle
        ? { bundle: version.bundle, sizeBytes: version.sizeBytes }
        : version.sha256
          ? { sha256: version.sha256, sizeBytes: version.sizeBytes }
          : null,
      server: version.server
        ? { kind: "http", source: "in-place", page: true, spec: version.server }
        : null,
      pageSource: version.server ? "server" : version.sha256 || version.bundle ? "pages" : null,
      createdByRun: version.createdByRun,
      publishKey: version.publishKey,
      prunedAt:
        version.prunedAt ??
        (version.sha256 || version.bundle || version.server ? null : version.createdAt),
    })),
  );
  const access = await database
    .selectFrom("appAccess")
    .selectAll()
    .where("appId", "=", appId as never)
    .orderBy("id")
    .execute();
  expect(
    await database
      .selectFrom("pluginAccess")
      .selectAll()
      .where("pluginId", "=", appId)
      .orderBy("id")
      .execute(),
  ).toEqual(access.map(({ appId: pluginId, ...row }) => ({ ...row, pluginId })));
  const kv =
    expectedKv ??
    (
      await database
        .selectFrom("appKv")
        .selectAll()
        .where("appId", "=", appId as never)
        .orderBy("key")
        .execute()
    ).map(({ appId: pluginId, ...row }) => ({ ...row, pluginId }));
  expect(
    await database
      .selectFrom("pluginKv")
      .selectAll()
      .where("pluginId", "=", appId)
      .orderBy("key")
      .execute(),
  ).toEqual(kv);
}

async function registrySnapshot() {
  const rows = async (table: string, order: string) =>
    (
      await sql<Record<string, unknown>>`select xmin::text as xmin, * from ${sql.table(table)}
        order by ${sql.raw(order)}`.execute(database)
    ).rows;
  return {
    ids: await rows("plugin_registry_ids", "kind, legacy_id"),
    plugins: await rows("plugin_registry_plugins", "id"),
    versions: await rows("plugin_registry_versions", "plugin_id, version"),
    versionIds: await rows("plugin_registry_version_ids", "plugin_id, legacy_version_id"),
    servers: await rows("plugin_servers", "plugin_id"),
    access: await rows("plugin_access", "id"),
    kv: await rows("plugin_kv", "plugin_id, key"),
    hosted: await rows("plugin_hosted_deployments", "plugin_id"),
    cleanup: await rows("plugin_hosted_cleanup_queue", "plugin_id"),
  };
}

const html = (publishKey: string, appId?: string, hash = sha) =>
  store.commit({
    scope,
    ...(appId ? { appId: appId as never } : {}),
    name: "Notes",
    publishKey,
    html: { sha256: hash, sizeBytes: 10 },
  });

/** A link is shared only through the hosted service: publish the page there, then grant. */
async function share(appId: string) {
  const at = new Date("2026-11-01T00:00:00Z");
  await store.upsertHostedDeployment(p.userId, appId as never, {
    deploymentId: `had_${randomUUID()}` as AppHostedDeploymentId,
    kind: "static",
    status: "live",
    url: "https://shared.example.invalid",
    live: { sourceVersion: 1, deployedAt: at },
    operation: null,
    failure: null,
    persistentData: false,
    envKeys: [],
    unsharedAt: null,
    cleanupAt: null,
    archivedAt: null,
    updatedAt: at,
  });
  return store.grantAccess({
    ownerId: p.userId,
    appId,
    kind: "link",
    expiresAt: null,
    identity: identity("app.access.grant"),
    externalLink: "https://shared.example.invalid/share/link",
  });
}

it("projects publish with pruning, rollback, access, KV, hosted state and delete through AppStore", async () => {
  const { appId } = await html("first");
  await expectMirrored(appId);
  for (let index = 2; index <= appVersionRetentionLimit + 2; index += 1)
    await html(`publish-${index}`, appId, index % 2 ? sha : otherSha);
  // The oldest versions lost their payloads and stay as pruned replay receipts.
  expect(
    await database
      .selectFrom("pluginRegistryVersions")
      .select(["version", "prunedAt", "pages"])
      .where("pluginId", "=", appId)
      .where("prunedAt", "is not", null)
      .orderBy("version")
      .execute(),
  ).toMatchObject([
    { version: 1, pages: null },
    { version: 2, pages: null },
  ]);
  await expectMirrored(appId);

  await store.rollback(p.userId, appId, 5);
  expect(await registry.get(p.userId, appId)).toMatchObject({ activeVersion: 5 });
  await expectMirrored(appId);

  await store.kvSet(p.userId, appId, "counter", { value: 1 });
  const counter = await store.kvSet(p.userId, appId, "counter", { value: 2 });
  await store.kvSet(p.userId, appId, "other", "x");
  await store.kvDelete(p.userId, appId, "other");
  const expectedKv = [
    {
      pluginId: appId,
      key: "counter",
      value: { value: 2 },
      sizeBytes: 11,
      updatedAt: counter.updatedAt,
    },
  ];
  await expectMirrored(appId, expectedKv);

  // A link is shared only through the hosted service, so the page is published there first.
  const publishedAt = new Date("2026-11-01T00:00:00Z");
  const page: AppHostedRecord = {
    deploymentId: `had_${randomUUID()}` as AppHostedDeploymentId,
    kind: "static",
    status: "live",
    url: "https://page.example.invalid",
    live: { sourceVersion: 5, deployedAt: publishedAt },
    operation: null,
    failure: null,
    persistentData: false,
    envKeys: [],
    unsharedAt: null,
    cleanupAt: null,
    archivedAt: null,
    updatedAt: publishedAt,
  };
  await store.upsertHostedDeployment(p.userId, appId, page);
  await expectMirrored(appId, expectedKv);
  const granted = await store.grantAccess({
    ownerId: p.userId,
    appId,
    kind: "link",
    expiresAt: null,
    identity: identity("app.access.grant"),
    externalLink: "https://page.example.invalid/share/link",
  });
  await expectMirrored(appId, expectedKv);
  await store.revokeAccess({
    ownerId: p.userId,
    appId,
    accessId: granted.accessId,
    identity: identity("app.access.revoke"),
  });
  expect(
    await database
      .selectFrom("pluginAccess")
      .select("revokedAt")
      .where("id", "=", granted.accessId)
      .executeTakeFirstOrThrow(),
  ).toMatchObject({ revokedAt: expect.any(Date) });
  await expectMirrored(appId, expectedKv);
  // Unsharing while a newer upload is being cancelled, then archiving, each project.
  const unsharedAt = new Date("2026-11-02T00:00:00Z");
  const unshared: AppHostedRecord = {
    ...page,
    status: "unshared",
    operation: { stage: "uploading", sourceVersion: 6, startedAt: unsharedAt, cancelling: true },
    unsharedAt,
    cleanupAt: unsharedAt,
    updatedAt: unsharedAt,
  };
  expect(await store.updateHostedDeployment(p.userId, appId, unshared)).toBe("updated");
  await expectMirrored(appId, expectedKv);
  expect(
    await database
      .selectFrom("pluginHostedDeployments")
      .select(["kind", "status", "operationCancelling", "unsharedAt", "cleanupAt", "archivedAt"])
      .where("pluginId", "=", appId)
      .executeTakeFirstOrThrow(),
  ).toEqual({
    kind: "static",
    status: "unshared",
    operationCancelling: true,
    unsharedAt,
    cleanupAt: unsharedAt,
    archivedAt: null,
  });
  const archivedAt = new Date("2026-11-03T00:00:00Z");
  expect(
    await store.updateHostedDeployment(p.userId, appId, {
      ...unshared,
      status: "archived",
      live: null,
      operation: null,
      archivedAt,
      updatedAt: archivedAt,
    }),
  ).toBe("updated");
  await expectMirrored(appId, expectedKv);

  // Hosted state belongs to a server app.
  const reservation = await store.reserve({
    scope,
    creationKey: `${p.runId}:hosted`,
    name: "Hosted",
    computerId: p.agentHome.computerId,
  });
  const server = await store.commit({
    scope,
    appId: reservation.appId,
    name: "Hosted",
    publishKey: "server",
    server: { folder: { ...p.agentHome, path: `${p.agentHome.path}/app` }, command: "node s.js" },
    serverGeneration: reservation.generation,
  });
  expect(
    await database
      .selectFrom("pluginServers")
      .selectAll()
      .where("pluginId", "=", server.appId)
      .execute(),
  ).toMatchObject([{ version: 1, desiredState: "running", port: reservation.port }]);
  const deployedAt = new Date("2026-11-01T00:00:00Z");
  const hosted: AppHostedRecord = {
    deploymentId: `had_${randomUUID()}` as AppHostedDeploymentId,
    kind: "server",
    status: "live",
    url: "https://hosted.example.invalid",
    live: { sourceVersion: 1, deployedAt },
    operation: { stage: "building" as const, sourceVersion: 1, startedAt: deployedAt },
    failure: null,
    persistentData: true,
    envKeys: ["KEY"],
    unsharedAt: null,
    cleanupAt: null,
    archivedAt: null,
    updatedAt: deployedAt,
  };
  await store.upsertHostedDeployment(p.userId, server.appId, hosted);
  await expectMirrored(server.appId);
  expect(
    await store.updateHostedDeployment(p.userId, server.appId, { ...hosted, operation: null }),
  ).toBe("updated");
  await expectMirrored(server.appId);

  // Removing an app with a cloud copy queues its cloud removal, kept after the app is gone.
  await store.remove(appId, async () => []);
  await expectMirrored(appId);
  expect(await database.selectFrom("pluginKv").selectAll().execute()).toEqual([]);
  await expectMirrored(server.appId);
  await store.remove(server.appId, async () => []);
  await expectMirrored(server.appId);
  expect(
    await database
      .selectFrom("pluginHostedCleanupQueue")
      .select("pluginId")
      .orderBy("pluginId")
      .execute(),
  ).toEqual([appId, server.appId].sort().map((pluginId) => ({ pluginId })));
  const marks = {
    app: await store.pendingHostedCleanup(appId),
    server: await store.pendingHostedCleanup(server.appId),
  };
  // Queued again after its removal began: the removal leaves it owed.
  await store.queueHostedCleanup(server.appId);
  await store.completePendingHostedCleanup(appId, marks.app);
  await store.completePendingHostedCleanup(server.appId, marks.server);
  expect(
    await database.selectFrom("pluginHostedCleanupQueue").select("pluginId").execute(),
  ).toEqual([{ pluginId: server.appId }]);
  await store.completePendingHostedCleanup(
    server.appId,
    await store.pendingHostedCleanup(server.appId),
  );
  expect(await database.selectFrom("pluginHostedCleanupQueue").selectAll().execute()).toEqual([]);
});

it("lets a writer create an app with its KV, access and hosted rows in one transaction", async () => {
  const appId = AppIdSchema.parse(`app_${randomUUID()}`);
  const accessId = randomUUID();
  await database.transaction().execute(async (tx) => {
    await tx
      .insertInto("apps")
      .values({
        id: appId,
        ownerId: p.userId,
        computerId: p.runnerId,
        threadId: p.threadId,
        runId: p.runId,
        name: "One transaction",
        creationKey: appId,
        latestVersion: 1,
      })
      .execute();
    await tx
      .insertInto("appKv")
      .values({ appId, key: "k", value: JSON.stringify(1) as never, sizeBytes: 1 })
      .execute();
    await tx
      .insertInto("appAccess")
      .values({
        id: accessId,
        appId,
        kind: "link",
        grantedBy: { kind: "user-session" } as never,
        createdAt: new Date(),
        externalLink: null,
      })
      .execute();
    await tx
      .insertInto("appVersions")
      .values({
        appId,
        version: 1,
        sha256: sha,
        sizeBytes: 10,
        publishKey: appId,
        createdByRun: null,
      })
      .execute();
    // The hosted row names a version the registry already holds when the deferred checks run.
    await tx
      .insertInto("pluginHostedDeployments")
      .values({
        pluginId: appId,
        deploymentId: `had_${randomUUID()}` as never,
        kind: "server",
        status: "live",
        url: "https://hosted.example.invalid",
        persistentData: false,
        envKeys: "[]" as never,
        liveVersion: 1,
        operationCancelling: false,
        updatedAt: new Date(),
      })
      .execute();
  });
  await expectMirrored(appId);
  expect(await registry.get(p.userId, appId)).toMatchObject({ activeVersion: 1 });
  // The hosted row names a version of its own plugin, checked when the writer commits.
  expect(
    await database
      .selectFrom("pluginHostedDeployments")
      .select(["pluginId", "liveVersion", "status"])
      .execute(),
  ).toEqual([{ pluginId: appId, liveVersion: 1, status: "live" }]);
  // A version the plugin never had is refused.
  await expect(
    database
      .updateTable("pluginHostedDeployments")
      .set({ operationVersion: 2, operationStage: "uploading", operationStartedAt: new Date() })
      .where("pluginId", "=", appId)
      .execute(),
  ).rejects.toThrow(/plugin_hosted_deployments_operation_version_fkey/u);
});

it("commits every legacy-legal app row, projecting what the registry cannot hold as pruned or inactive", async () => {
  const appId = AppIdSchema.parse(`app_${randomUUID()}`);
  // A published pointer before its version exists commits, with no active version yet.
  await database
    .insertInto("apps")
    .values({
      id: appId,
      ownerId: p.userId,
      computerId: p.runnerId,
      threadId: null,
      runId: null,
      name: "Early pointer",
      creationKey: appId,
      latestVersion: 2,
    })
    .execute();
  await expectMirrored(appId);
  expect(await registry.get(p.userId, appId)).toMatchObject({
    latestVersion: 2,
    activeVersion: null,
  });
  // An unpruned version with no payload commits as a pruned registry version.
  await database
    .insertInto("appVersions")
    .values({
      appId,
      version: 1,
      sha256: null,
      sizeBytes: null,
      publishKey: "empty",
      createdByRun: null,
    })
    .execute();
  await expectMirrored(appId);
  await database
    .insertInto("appVersions")
    .values({
      appId,
      version: 2,
      sha256: sha,
      sizeBytes: 10,
      publishKey: "two",
      createdByRun: null,
    })
    .execute();
  expect(await registry.get(p.userId, appId)).toMatchObject({ activeVersion: 2 });
  await expectMirrored(appId);
});

it("writes nothing for a legacy update that changes no projected column", async () => {
  const { appId } = await html("first");
  const granted = await share(appId);
  await store.kvSet(p.userId, appId, "counter", { value: 1 });
  for (let index = 2; index <= 4; index += 1) await html(`publish-${index}`, appId);
  const before = await registrySnapshot();

  await database.updateTable("apps").set({ name: "Notes" }).where("id", "=", appId).execute();
  await sql`update app_versions set sha256 = sha256 where app_id = ${appId}`.execute(database);
  await sql`update app_access set last_used_at = last_used_at where id = ${granted.accessId}`.execute(
    database,
  );
  await sql`update app_kv set value = value where app_id = ${appId}`.execute(database);
  expect(await registrySnapshot()).toEqual(before);

  // A projected change rewrites only its own row: the app, not every version.
  await database
    .updateTable("apps")
    .set({ updatedAt: new Date("2026-12-01T00:00:00Z") })
    .where("id", "=", appId)
    .execute();
  const after = await registrySnapshot();
  expect(after.plugins).not.toEqual(before.plugins);
  expect(after.versions).toEqual(before.versions);
  expect({ ...after, plugins: before.plugins }).toEqual(before);
});

it("reruns the app and engine adapters over a projected Home without changing the registry", async () => {
  const { appId } = await html("first");
  await html("second", appId);
  await share(appId);
  const before = await registrySnapshot();
  await sql`select registry_sync_app(id) from apps order by id`.execute(database);
  await sql`select install_engine_plugin_registry_adapter()`.execute(database);
  expect(await registrySnapshot()).toEqual(before);
});

it("projects local package register and update through PluginStore", async () => {
  const id = createIntegrationId("installation");
  const plugins = new PluginStore(database);
  await plugins.install({
    id,
    name: "notes-package",
    source: { directory: "packages/notes" },
    actorUserId: p.userId,
    digest: sha,
    packageFormat: "opensteer.plugin-package/2",
    manifest: { name: "notes-package", version: "1.0.0" },
  });
  const canonical = async () =>
    (
      await database
        .selectFrom("pluginRegistryIds")
        .select("pluginId")
        .where("kind", "=", "package")
        .where("legacyId", "=", id)
        .executeTakeFirstOrThrow()
    ).pluginId;
  const pluginId = await canonical();
  const versions = () =>
    database
      .selectFrom("pluginRegistryVersions")
      .selectAll()
      .where("pluginId", "=", pluginId)
      .orderBy("version", "desc")
      .execute();
  expect(await versions()).toMatchObject([{ version: 1, packageDigest: sha }]);
  await plugins.update({
    pluginId: id,
    digest: otherSha,
    packageFormat: "opensteer.plugin-package/2",
    manifest: { name: "notes-package", version: "2.0.0" },
  });
  expect(await canonical()).toBe(pluginId);
  expect(await versions()).toMatchObject([
    { version: 2, packageDigest: otherSha },
    { version: 1, packageDigest: sha },
  ]);
});
