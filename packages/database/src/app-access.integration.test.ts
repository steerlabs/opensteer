import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { AppStore } from "./app-store.js";
import { createDatabase } from "./connection.js";
import { installPersonalMutationHooks } from "./personal-mutation.js";
import { seedPrivatePublisher } from "./private-publisher.test-support.js";
import { admitAppVisitor } from "./resource-access.js";
import type { Kysely } from "kysely";
import type { DatabaseSchema } from "./schema.js";
import { cloneTestDatabase } from "./test-database.test-support.js";

/** A Home with one publisher and the store's sharing, for one test; dropped after. */
async function sharing(test: (fixture: Awaited<ReturnType<typeof setUp>>) => Promise<void>) {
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
    await test(await setUp(seed, database));
  } finally {
    await seed.destroy();
    await database.destroy();
    await clone.drop();
  }
}
async function setUp(seed: Kysely<DatabaseSchema>, database: Kysely<DatabaseSchema>) {
  const p = await seedPrivatePublisher(seed);
  const store = new AppStore(database);
  const scope = {
    threadId: p.threadId,
    runId: p.runId,
    userId: p.userId,
    environmentId: p.environmentId,
  };
  const page = async (publishKey: string, appId?: string) =>
    (
      await store.commit({
        scope,
        ...(appId ? { appId: appId as never } : {}),
        name: "Notes",
        publishKey,
        html: { sha256: "a".repeat(64), sizeBytes: 10 },
      })
    ).appId;
  const grant = (appId: string, key: string, expiresAt: Date | null = null) =>
    store.grantAccess({
      ownerId: p.userId,
      appId,
      kind: "link",
      expiresAt,
      identity: {
        requestedBy: p.userId,
        idempotencyKey: key,
        type: "app.access.grant",
        request: { key },
        authoritySource: { kind: "user-session", userId: p.userId },
      },
    });
  const used = async (id: string) =>
    (
      await database
        .selectFrom("appAccess")
        .select("lastUsedAt")
        .where("id", "=", id)
        .executeTakeFirstOrThrow()
    ).lastUsedAt;
  const decided = {
    ownerId: p.userId,
    version: { version: 1, sha256: "a".repeat(64), sizeBytes: 10 },
  };
  return { p, store, scope, page, grant, used, decided, database };
}

it("opens an app to an entry of its access list only while every term of the one decision holds", () =>
  sharing(async ({ p, store, page, grant, used, decided, database }) => {
    const appId = await page("first");
    const other = await page("other");
    const { accessId } = await grant(appId, "grant-1");

    // A live entry of a page app opens it as its owner's, at the page version decided: from a
    // link (recording its use) and from a cookie (recording nothing).
    expect(await admitAppVisitor(database, { appId, accessId, use: true })).toEqual(decided);
    const firstUse = await used(accessId);
    expect(firstUse).toBeInstanceOf(Date);
    expect(await admitAppVisitor(database, { appId, accessId })).toEqual(decided);
    expect(await used(accessId)).toEqual(firstUse);

    // Each reason for no, by itself.
    // Not this app's entry, or no entry at all.
    expect(await admitAppVisitor(database, { appId: other, accessId })).toBeNull();
    expect(await admitAppVisitor(database, { appId, accessId: randomUUID() })).toBeNull();
    expect(await admitAppVisitor(database, { appId, accessId: "not-an-id" })).toBeNull();
    // A second entry neither ends nor changes the first: each is its own row.
    const second = await grant(appId, "grant-2");
    expect(await admitAppVisitor(database, { appId, accessId })).toEqual(decided);
    expect(await admitAppVisitor(database, { appId, accessId: second.accessId })).toEqual(decided);

    // Expiry, at the boundary: open before it, closed at it and after.
    const expiresAt = new Date(Date.now() + 60_000);
    const expiring = await grant(appId, "grant-expiring", expiresAt);
    const at = (ms: number) => new Date(expiresAt.getTime() + ms);
    expect(
      await admitAppVisitor(database, { appId, accessId: expiring.accessId, at: at(-1) }),
    ).toEqual(decided);
    expect(
      await admitAppVisitor(database, { appId, accessId: expiring.accessId, at: at(0) }),
    ).toBeNull();
    expect(
      await admitAppVisitor(database, { appId, accessId: expiring.accessId, at: at(1) }),
    ).toBeNull();
    // An expired link's redemption records no use.
    await admitAppVisitor(database, { appId, accessId: expiring.accessId, use: true, at: at(0) });
    expect(await used(expiring.accessId)).toBeNull();

    // Its owner disabled: closed, and no use recorded (the review's probe admitted it here).
    await database
      .updateTable("users")
      .set({ disabledAt: new Date() })
      .where("id", "=", p.userId)
      .execute();
    expect(
      await admitAppVisitor(database, { appId, accessId: second.accessId, use: true }),
    ).toBeNull();
    expect(await used(second.accessId)).toBeNull();
    await database
      .updateTable("users")
      .set({ disabledAt: null })
      .where("id", "=", p.userId)
      .execute();
    expect(await admitAppVisitor(database, { appId, accessId: second.accessId })).toEqual(decided);

    // The list says which apps are shared, in the statement that reads them.
    const listed = async () =>
      Object.fromEntries((await store.list(p.userId)).map((app) => [app.id, app.shared]));
    expect(await listed()).toEqual({ [appId]: true, [other]: false });
  }));

it("ends entries one by one or all at once, makes an app private when a server is published, and goes with its app", () =>
  sharing(async ({ p, store, scope, page, grant, decided, database }) => {
    const appId = await page("first");
    const other = await page("other");
    const { accessId } = await grant(appId, "grant-1");
    const second = await grant(appId, "grant-2");
    const expiring = await grant(appId, "grant-expiring", new Date(Date.now() + 60_000));
    // Revoked: one entry ends only that entry; every entry makes the app private.
    const owner = { kind: "user-session", userId: p.userId };
    const revoke = (key: string, entry?: string) =>
      store.revokeAccess({
        ownerId: p.userId,
        appId,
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
    expect(await admitAppVisitor(database, { appId, accessId: second.accessId })).toBeNull();
    expect(await admitAppVisitor(database, { appId, accessId })).toEqual(decided);
    // A repeat of the same key answers what the first did and changes nothing.
    expect(await revoke("revoke-1", second.accessId)).toEqual({ revoked: [second.accessId] });
    expect(await revoke("revoke-all")).toEqual({
      revoked: [accessId, expiring.accessId].sort(),
    });
    expect(await admitAppVisitor(database, { appId, accessId })).toBeNull();
    expect(await store.access(p.userId, [appId])).toEqual([]);
    expect(
      Object.fromEntries((await store.list(p.userId)).map((app) => [app.id, app.shared])),
    ).toEqual({ [appId]: false, [other]: false });

    // A shared page republished as a server: its publish makes it private, as "make private"
    // does, so nothing is shared again if it becomes a page later.
    const later = await grant(appId, "grant-later");
    const kept = await grant(other, "grant-other");
    const server = await store.prepareServer({
      scope,
      appId: appId as never,
      computerId: p.agentHome.computerId,
    });
    const published = await store.commit({
      scope,
      appId: appId as never,
      name: "Notes",
      publishKey: "server",
      server: { folder: { ...p.agentHome, path: `${p.agentHome.path}/app` }, command: "node s" },
      serverGeneration: server.generation,
    });
    expect(published.revokedAccess).toEqual([later.accessId]);
    expect(await admitAppVisitor(database, { appId, accessId: later.accessId })).toBeNull();
    // And a server app takes no new entry.
    await expect(grant(appId, "grant-server")).rejects.toMatchObject({
      reason: "app-share-server",
    });
    // A page again: still private. The other app's entry was never touched.
    await page("page-again", appId);
    expect(await admitAppVisitor(database, { appId, accessId: later.accessId })).toBeNull();
    expect(await store.access(p.userId, [appId])).toEqual([]);
    expect(
      await admitAppVisitor(database, { appId: other, accessId: kept.accessId }),
    ).not.toBeNull();

    // A page again, shared again: being deleted closes it, and the list goes with its app.
    const last = await grant(appId, "grant-last");
    expect(await admitAppVisitor(database, { appId, accessId: last.accessId })).not.toBeNull();
    await database
      .updateTable("apps")
      .set({ deleting: true })
      .where("id", "=", appId as never)
      .execute();
    expect(await admitAppVisitor(database, { appId, accessId: last.accessId })).toBeNull();
    await store.remove(appId as never, async () => []);
    expect(
      await database
        .selectFrom("appAccess")
        .select("id")
        .where("appId", "=", appId as never)
        .execute(),
    ).toEqual([]);
  }));

it("records who granted an entry as the command ledger records a sender, and shows the owner the live ones", async () => {
  const clone = await cloneTestDatabase("host");
  const seed = createDatabase<DatabaseSchema>({ connectionString: clone.url });
  const database = createDatabase<DatabaseSchema>({ connectionString: clone.url });
  try {
    const p = await seedPrivatePublisher(seed);
    const store = new AppStore(database);
    const { appId } = await store.commit({
      scope: {
        threadId: p.threadId,
        runId: p.runId,
        userId: p.userId,
        environmentId: p.environmentId,
      },
      name: "Notes",
      publishKey: "first",
      html: { sha256: "a".repeat(64), sizeBytes: 10 },
    });
    const agent = { kind: "mcp", callerKind: "run", callerKey: `run:${p.runId}` };
    const granted = await store.grantAccess({
      ownerId: p.userId,
      appId,
      kind: "link",
      expiresAt: null,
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
        appId,
        kind: "link",
        expiresAt: null,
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
      appId,
      kind: "link",
      grantedBy: agent,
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
        appId,
        kind: "link",
        expiresAt: null,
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
