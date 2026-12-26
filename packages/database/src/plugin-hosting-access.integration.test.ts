import { randomUUID } from "node:crypto";
import { sql, type Kysely } from "kysely";
import { expect, it } from "vitest";
import { PluginStore } from "./plugin-store.js";
import { PluginHostingStore } from "./plugin-hosting-store.js";
import { publishTestPlugin } from "./plugin-publication.test-support.js";
import { appUnifiedHostedPublishingMigrationName } from "./app-unified-hosted-migration.js";
import { companyOf } from "./company.js";
import { ofNoCompany, putCompanyInForce } from "./company.test-support.js";
import { createDatabase } from "./connection.js";
import { migrateToLatest, migrationProvider } from "./migrations.js";
import { installPersonalMutationHooks } from "./personal-mutation.js";
import { seedPrivatePublisher } from "./private-publisher.test-support.js";
import type { DatabaseSchema } from "./schema.js";
import { cloneTestDatabase } from "./test-database.test-support.js";

/** A Home with one publisher and the store's unified cloud sharing, for one test; dropped after. */
async function sharing(test: (fixture: Awaited<ReturnType<typeof setUp>>) => Promise<void>) {
  const clone = await cloneTestDatabase("host");
  const seed = ofNoCompany(createDatabase({ connectionString: clone.url }));
  const database = ofNoCompany(createDatabase({ connectionString: clone.url }));
  installPersonalMutationHooks(database, {
    wake() {},
    onFailure(error) {
      throw error;
    },
  });
  try {
    await test(await setUp(seed, database));
  } finally {
    await seed.destroy();
    await database.destroy();
    await clone.drop();
  }
}

async function setUp(seed: Kysely<DatabaseSchema>, database: Kysely<DatabaseSchema>) {
  const p = await seedPrivatePublisher(seed);
  const store = new PluginHostingStore(database);
  const scope = {
    threadId: p.threadId,
    runId: p.runId,
    userId: p.userId,
    environmentId: p.environmentId,
  };
  const page = async (publishKey: string, appId?: string) =>
    (
      await publishTestPlugin(database, {
        ...scope,
        ownerId: p.userId,
        ...(appId ? { pluginId: appId } : {}),
        name: "Notes",
        publishKey,
        pageSource: "pages",
        pages: { sha256: "a".repeat(64), sizeBytes: 10 },
      })
    ).pluginId;
  const markHosted = async (appId: string, kind: "static" | "server" = "static") => {
    await store.upsertHostedDeployment(p.userId, appId, {
      deploymentId: `had_${randomUUID()}` as never,
      url: `https://app${appId.slice(-8)}.opensteerapp.test`,
      kind,
      status: "live",
      live: { sourceVersion: 1, deployedAt: new Date() },
      operation: null,
      failure: null,
      persistentData: false,
      envKeys: [],
      unsharedAt: null,
      cleanupAt: null,
      archivedAt: null,
      updatedAt: new Date(),
    });
  };
  const grant = (
    appId: string,
    key: string,
    expiresAt: Date | null = null,
    externalLink: string | null = `https://app.opensteerapp.test/?opensteer-share=${key}`,
  ) =>
    store.grantAccess({
      ownerId: p.userId,
      pluginId: appId,
      kind: "link",
      expiresAt,
      externalLink,
      identity: {
        requestedBy: p.userId,
        idempotencyKey: key,
        type: "app.access.grant",
        request: { key },
        authoritySource: { kind: "user-session", userId: p.userId },
      },
    });
  return { p, store, scope, page, markHosted, grant, database };
}

it("keeps hosted releases and cloud links when retiring local Home links at upgrade", async () => {
  const clone = await cloneTestDatabase("host");
  const database = ofNoCompany(createDatabase({ connectionString: clone.url }));
  try {
    await sql`drop schema public cascade; create schema public`.execute(database);
    await migrateToLatest(database, {
      async getMigrations() {
        const migrations = await migrationProvider().getMigrations();
        return Object.fromEntries(
          Object.entries(migrations).filter(
            ([name]) => name < appUnifiedHostedPublishingMigrationName,
          ),
        );
      },
    });

    const owner = await seedPrivatePublisher(database);
    const appId = `app_${randomUUID()}`;
    const hostedId = `had_${randomUUID()}`;
    const localId = randomUUID();
    const cloudId = randomUUID();
    const origin = "https://appnotes.opensteerapp.test";
    const cloudLink = `${origin}/?opensteer-share=fixture`;
    await sql`insert into apps (id, owner_id, computer_id, thread_id, run_id, name, latest_version)
      values (${appId}, ${owner.userId}, ${owner.runnerId}, ${owner.threadId}, ${owner.runId}, 'Notes', 3)`.execute(
      database,
    );
    const serverSpec = JSON.stringify({
      folder: { computerId: owner.runnerId, path: "/tmp/notes-server" },
      command: "node server.mjs",
    });
    for (const version of [1, 2, 3])
      await sql`insert into app_versions(app_id,version,sha256,size_bytes,server,created_by_run,publish_key)
        values(${appId},${version},null,null,${serverSpec}::jsonb,${owner.runId},${`${appId}:${version}`})`.execute(
        database,
      );
    await sql`insert into app_hosted_deployments
      (app_id, deployment_id, url, persistent_data, live_version, deployed_at)
      values (${appId}, ${hostedId}, ${origin}, true, 2, now())`.execute(database);
    // A legacy row naming a version its app no longer has: carried with no version, never a
    // reference that would refuse the Host's start.
    const orphanId = `app_${randomUUID()}`;
    await sql`insert into apps (id, owner_id, computer_id, thread_id, run_id, name, latest_version)
      values (${orphanId}, ${owner.userId}, ${owner.runnerId}, ${owner.threadId}, ${owner.runId}, 'Orphan', 7)`.execute(
      database,
    );
    await sql`insert into app_hosted_deployments
      (app_id, deployment_id, url, persistent_data, live_version, deployed_at)
      values (${orphanId}, ${`had_${randomUUID()}`}, 'https://orphan.opensteerapp.test', false, 7, now())`.execute(
      database,
    );
    await sql`insert into app_access (id, app_id, kind, granted_by, created_at, external_link)
      values (${localId}::uuid, ${appId}, 'link', '{}', now(), null),
             (${cloudId}::uuid, ${appId}, 'link', '{}', now(), ${cloudLink})`.execute(database);

    await migrateToLatest(database);

    expect(
      await database
        .selectFrom("pluginHostedDeployments")
        .selectAll()
        .where("pluginId", "=", orphanId)
        .executeTakeFirst(),
    ).toMatchObject({ pluginId: orphanId, status: "live", liveVersion: null });
    expect(
      await database
        .selectFrom("pluginHostedDeployments")
        .selectAll()
        .where("pluginId", "=", appId)
        .executeTakeFirst(),
    ).toMatchObject({
      pluginId: appId,
      deploymentId: hostedId,
      url: origin,
      kind: "server",
      status: "live",
      liveVersion: 2,
      persistentData: true,
    });
    const entries = await database.selectFrom("pluginAccess").selectAll().execute();
    expect(entries.find(({ id }) => id === localId)).toMatchObject({ revokedAt: expect.any(Date) });
    expect(entries.find(({ id }) => id === cloudId)).toMatchObject({
      revokedAt: null,
      externalLink: cloudLink,
    });
  } finally {
    await database.destroy();
    await clone.drop();
  }
});

it("requires cloud publication before granting share links, respects expiry, and reports shared in list", () =>
  sharing(async ({ p, store, page, markHosted, grant, database }) => {
    const appId = await page("first");
    const other = await page("other");

    // Before cloud publishing, both missing externalLink and missing appHostedDeployments are refused.
    await expect(grant(appId, "grant-unhosted")).rejects.toMatchObject({
      reason: "app-share-not-published",
    });
    await markHosted(appId, "static");
    await expect(grant(appId, "grant-no-link", null, null)).rejects.toMatchObject({
      reason: "app-share-not-published",
    });

    const first = await grant(appId, "grant-1");
    const second = await grant(appId, "grant-2");
    const expiresAt = new Date(Date.now() + 60_000);
    const expiring = await grant(appId, "grant-expiring", expiresAt);

    // At current time all 3 links are live; at/after expiresAt only 2 remain live.
    expect((await store.access(p.userId, [appId])).map((row) => row.id).sort()).toEqual(
      [first.accessId, second.accessId, expiring.accessId].sort(),
    );
    expect((await store.access(p.userId, [appId], expiresAt)).map((row) => row.id).sort()).toEqual(
      [first.accessId, second.accessId].sort(),
    );

    // The list says which apps are shared, in the statement that reads them.
    const listed = async () =>
      Object.fromEntries(
        (await new PluginStore(database).inventoryPage(p.userId, { limit: 500 })).items.map(
          (app) => [app.id, app.shared],
        ),
      );
    expect(await listed()).toEqual({ [appId]: true, [other]: false });
  }));

it("grants no link to a plugin of the company's, also one that became its in the meantime", () =>
  sharing(async ({ store, p, page, markHosted, grant, database }) => {
    const appId = await page("first");
    await markHosted(appId, "static");
    const source = (value: object) =>
      database
        .updateTable("plugins")
        .set({ source: JSON.stringify(value) as never })
        .where("id", "=", appId)
        .execute();
    const mine = { origin: "catalog", id: "notes", installed: { version: 1, digest: "one" } };
    await source(mine);
    putCompanyInForce(database, { name: "Acme", plugins: { notes: { catalog: "notes" } } });
    const own = await grant(appId, "grant-own");
    await source({ ...mine, company: { key: "notes", own: true } });
    await expect(grant(appId, "grant-given")).rejects.toMatchObject({
      reason: "company-managed",
      message: "Acme manages this plugin, so it can't be shared here.",
    });
    expect((await store.access(p.userId, [appId])).map(({ id }) => id)).toEqual([own.accessId]);
    companyOf(database).set(null);
  }));

it("ends entries one by one or all at once, preserves cloud links across local republish, and removes with the app", () =>
  sharing(async ({ p, store, scope, page, markHosted, grant, database }) => {
    const appId = await page("first");
    const other = await page("other");
    await markHosted(appId, "static");
    await markHosted(other, "static");

    const { accessId } = await grant(appId, "grant-1");
    const second = await grant(appId, "grant-2");
    const expiring = await grant(appId, "grant-expiring", new Date(Date.now() + 60_000));

    const owner = { kind: "user-session", userId: p.userId };
    const revoke = (key: string, entry?: string) =>
      store.revokeAccess({
        ownerId: p.userId,
        pluginId: appId,
        ...(entry ? { accessId: entry } : {}),
        identity: {
          requestedBy: p.userId,
          idempotencyKey: key,
          type: "app.access.revoke",
          request: { key },
          authoritySource: owner,
        },
      });
    expect(await revoke("revoke-1", second.accessId)).toEqual({ revoked: [second.accessId] });
    // A repeat of the same key answers what the first did and changes nothing.
    expect(await revoke("revoke-1", second.accessId)).toEqual({ revoked: [second.accessId] });
    expect(await revoke("revoke-all")).toEqual({
      revoked: [accessId, expiring.accessId].sort(),
    });
    expect(await store.access(p.userId, [appId])).toEqual([]);
    expect(
      Object.fromEntries(
        (await new PluginStore(database).inventoryPage(p.userId, { limit: 500 })).items.map(
          (app) => [app.id, app.shared],
        ),
      ),
    ).toEqual({ [appId]: false, [other]: false });

    // Local edits (even switching between static and server locally) never silently break the
    // existing cloud-shared links; removing the app deletes them together.
    const later = await grant(appId, "grant-later");
    const kept = await grant(other, "grant-other");
    const published = await publishTestPlugin(database, {
      ...scope,
      ownerId: p.userId,
      pluginId: appId,
      name: "Notes",
      publishKey: "server",
      computerId: p.agentHome.computerId,
      pageSource: "server",
      server: {
        kind: "start",
        spec: { folder: { ...p.agentHome, path: `${p.agentHome.path}/app` }, command: "node s" },
      },
    });
    expect(published.revokedAccess).toEqual([]);
    expect((await store.access(p.userId, [appId])).map((row) => row.id)).toEqual([later.accessId]);
    expect((await store.access(p.userId, [other])).map((row) => row.id)).toEqual([kept.accessId]);

    const plugins = new PluginStore(database);
    await plugins.markDeleting(p.userId, appId);
    expect(await plugins.remove(p.userId, appId)).toBe(true);
    expect(
      await database
        .selectFrom("pluginAccess")
        .select("id")
        .where("pluginId", "=", appId)
        .execute(),
    ).toEqual([]);
  }));

it("records who granted an entry as the command ledger records a sender, and shows the owner the live ones", async () => {
  const clone = await cloneTestDatabase("host");
  const seed = ofNoCompany(createDatabase({ connectionString: clone.url }));
  const database = ofNoCompany(createDatabase({ connectionString: clone.url }));
  try {
    const p = await seedPrivatePublisher(seed);
    const store = new PluginHostingStore(database);
    const { pluginId: appId } = await publishTestPlugin(database, {
      threadId: p.threadId,
      runId: p.runId,
      ownerId: p.userId,
      name: "Notes",
      publishKey: "first",
      pageSource: "pages",
      pages: { sha256: "a".repeat(64), sizeBytes: 10 },
    });
    await store.upsertHostedDeployment(p.userId, appId, {
      deploymentId: `had_${randomUUID()}` as never,
      url: "https://appnotes.opensteerapp.test",
      kind: "static",
      status: "live",
      live: { sourceVersion: 1, deployedAt: new Date() },
      operation: null,
      failure: null,
      persistentData: false,
      envKeys: [],
      unsharedAt: null,
      cleanupAt: null,
      archivedAt: null,
      updatedAt: new Date(),
    });
    const agent = { kind: "mcp", callerKind: "run", callerKey: `run:${p.runId}` };
    const externalLink = "https://appnotes.opensteerapp.test/?opensteer-share=secret_token";
    const granted = await store.grantAccess({
      ownerId: p.userId,
      pluginId: appId,
      kind: "link",
      expiresAt: null,
      externalLink,
      identity: {
        requestedBy: p.userId,
        idempotencyKey: "agent-grant",
        type: "app.access.grant",
        request: { appId, kind: "link" },
        authoritySource: agent,
      },
    });
    // The same key again is the same grant: one row.
    expect(
      await store.grantAccess({
        ownerId: p.userId,
        pluginId: appId,
        kind: "link",
        expiresAt: null,
        externalLink,
        identity: {
          requestedBy: p.userId,
          idempotencyKey: "agent-grant",
          type: "app.access.grant",
          request: { appId, kind: "link" },
          authoritySource: agent,
        },
      }),
    ).toEqual(granted);
    const [entry, ...rest] = await store.access(p.userId, [appId]);
    expect(rest).toEqual([]);
    expect(entry).toMatchObject({
      id: granted.accessId,
      pluginId: appId,
      kind: "link",
      grantedBy: agent,
      externalLink,
      expiresAt: null,
      lastUsedAt: null,
    });
    const ledger = await database
      .selectFrom("commands")
      .select(["authoritySource", "payload"])
      .where("idempotencyKey", "=", "agent-grant")
      .executeTakeFirstOrThrow();
    expect(ledger.authoritySource).toEqual(agent);
    // The ledger keeps the entry's id, never a link.
    expect(JSON.stringify(ledger.payload)).not.toContain("opensteer-share");
    // Someone else's app reads as nothing.
    await expect(
      store.grantAccess({
        ownerId: `user_${randomUUID()}` as never,
        pluginId: appId,
        kind: "link",
        expiresAt: null,
        externalLink,
        identity: {
          requestedBy: p.userId,
          idempotencyKey: "stranger",
          type: "app.access.grant",
          request: { appId },
          authoritySource: agent,
        },
      }),
    ).rejects.toMatchObject({ code: "not_found" });
  } finally {
    await seed.destroy();
    await database.destroy();
    await clone.drop();
  }
});
