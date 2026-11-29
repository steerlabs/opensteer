import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { AppStore } from "./app-store.js";
import { createDatabase } from "./connection.js";
import { installPersonalMutationHooks } from "./personal-mutation.js";
import { seedPrivatePublisher } from "./private-publisher.test-support.js";
import { admitAppVisitor } from "./resource-access.js";
import type { DatabaseSchema } from "./schema.js";
import { cloneTestDatabase } from "./test-database.test-support.js";

it("opens an app to an entry of its access list only while every term of the one decision holds", async () => {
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
    const person = (key: string) => ({
      requestedBy: p.userId,
      idempotencyKey: key,
      type: "app.access.grant",
      request: { key },
      authoritySource: { kind: "user-session", userId: p.userId },
    });
    const grant = (appId: string, key: string, expiresAt: Date | null = null) =>
      store.grantAccess({
        ownerId: p.userId,
        appId,
        kind: "link",
        expiresAt,
        identity: person(key),
      });
    const appId = await page("first");
    const other = await page("other");
    const { accessId } = await grant(appId, "grant-1");
    const revisionOf = async (id: string) =>
      Number(
        (
          await database
            .selectFrom("apps")
            .select("accessRevision")
            .where("id", "=", id as never)
            .executeTakeFirstOrThrow()
        ).accessRevision,
      );
    const revision = await revisionOf(appId);
    expect(revision).toBe(1);

    // A live entry of a page app opens it, as its owner, from a link and from a current cookie.
    expect(await admitAppVisitor(database, { appId, accessId })).toEqual({
      ownerId: p.userId,
      revision,
    });
    expect(await admitAppVisitor(database, { appId, accessId, revision })).toEqual({
      ownerId: p.userId,
      revision,
    });
    // Redeeming a link records its use; a cookie's question writes nothing.
    const used = async () =>
      (
        await database
          .selectFrom("appAccess")
          .select("lastUsedAt")
          .where("id", "=", accessId)
          .executeTakeFirstOrThrow()
      ).lastUsedAt;
    expect(await used()).toBeInstanceOf(Date);
    const firstUse = await used();
    await admitAppVisitor(database, { appId, accessId, revision });
    expect(await used()).toEqual(firstUse);

    // Each reason for no, by itself.
    // Not this app's entry, or no entry at all.
    expect(await admitAppVisitor(database, { appId: other, accessId })).toBeNull();
    expect(await admitAppVisitor(database, { appId, accessId: randomUUID() })).toBeNull();
    expect(await admitAppVisitor(database, { appId, accessId: "not-an-id" })).toBeNull();
    // A cookie issued under another revision.
    expect(await admitAppVisitor(database, { appId, accessId, revision: revision - 1 })).toBeNull();
    expect(await admitAppVisitor(database, { appId, accessId, revision: revision + 1 })).toBeNull();

    // Expiry, at the boundary: open before it, closed at it and after.
    const expiresAt = new Date(Date.now() + 60_000);
    const expiring = await grant(appId, "grant-expiring", expiresAt);
    const current = await revisionOf(appId);
    expect(current).toBe(2);
    const at = (ms: number) => new Date(expiresAt.getTime() + ms);
    expect(
      await admitAppVisitor(database, { appId, accessId: expiring.accessId, at: at(-1) }),
    ).toEqual({ ownerId: p.userId, revision: current });
    expect(
      await admitAppVisitor(database, { appId, accessId: expiring.accessId, at: at(0) }),
    ).toBeNull();
    expect(
      await admitAppVisitor(database, {
        appId,
        accessId: expiring.accessId,
        revision: current,
        at: at(0),
      }),
    ).toBeNull();
    expect(
      await admitAppVisitor(database, { appId, accessId: expiring.accessId, at: at(1) }),
    ).toBeNull();
    // A grant raised the revision: the first link still opens, its old cookie does not.
    expect(await admitAppVisitor(database, { appId, accessId, revision })).toBeNull();
    expect(await admitAppVisitor(database, { appId, accessId, revision: current })).not.toBeNull();

    // Revoked: one entry, then every entry. Each revoke raises the revision.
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
    expect(await revoke("revoke-1", expiring.accessId)).toEqual({ revoked: 1 });
    expect(await revisionOf(appId)).toBe(3);
    expect(
      await admitAppVisitor(database, { appId, accessId: expiring.accessId, at: at(-1) }),
    ).toBeNull();
    expect(await admitAppVisitor(database, { appId, accessId })).not.toBeNull();
    // A repeat of the same key answers what the first did and changes nothing.
    expect(await revoke("revoke-1", expiring.accessId)).toEqual({ revoked: 1 });
    expect(await revisionOf(appId)).toBe(3);
    expect(await revoke("revoke-all")).toEqual({ revoked: 1 });
    expect(await revisionOf(appId)).toBe(4);
    expect(await admitAppVisitor(database, { appId, accessId })).toBeNull();
    expect(await store.access(p.userId, [appId])).toEqual([]);

    // The current version is a server: closed to visitors, though the entry stands.
    const later = await grant(appId, "grant-later");
    expect(await admitAppVisitor(database, { appId, accessId: later.accessId })).not.toBeNull();
    const server = await store.prepareServer({
      scope,
      appId: appId as never,
      computerId: p.agentHome.computerId,
    });
    await store.commit({
      scope,
      appId: appId as never,
      name: "Notes",
      publishKey: "server",
      server: { folder: { ...p.agentHome, path: `${p.agentHome.path}/app` }, command: "node s" },
      serverGeneration: server.generation,
    });
    expect(await admitAppVisitor(database, { appId, accessId: later.accessId })).toBeNull();
    // And a server app takes no new entry.
    await expect(grant(appId, "grant-server")).rejects.toMatchObject({
      reason: "app-share-server",
    });
    // A page again: the standing entry opens it once more.
    await page("page-again", appId);
    expect(await admitAppVisitor(database, { appId, accessId: later.accessId })).not.toBeNull();

    // Being deleted, and deleted: closed, and the list goes with its app.
    await database
      .updateTable("apps")
      .set({ deleting: true })
      .where("id", "=", appId as never)
      .execute();
    expect(await admitAppVisitor(database, { appId, accessId: later.accessId })).toBeNull();
    await store.remove(appId as never, async () => []);
    expect(
      await database
        .selectFrom("appAccess")
        .select("id")
        .where("appId", "=", appId as never)
        .execute(),
    ).toEqual([]);
  } finally {
    await seed.destroy();
    await database.destroy();
    await clone.drop();
  }
});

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
      connectionName: null,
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
