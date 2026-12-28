import { expect } from "vitest";
import { withTimeout } from "@opensteer/shared/withTimeout";
import { AgentConnectionStore } from "./agent-connection-store.js";
import { withDatabaseOperationSignal } from "./operation-budget.js";
import { describeStore, type StoreFixture } from "./store.integration.test-support.js";
import { createDatabase } from "./connection.js";
import { ownTestDatabaseProducer } from "./test-database.test-support.js";
import { sql } from "kysely";
import { createHash, randomUUID } from "node:crypto";
import {
  everythingAgentGrant,
  AgentGrantSchema,
  createId,
  personalNoticeLifetimeMs,
  type AgentGrant,
} from "@opensteer/core";
import { admitAgentOperation, openAgentWork } from "./agent-work-store.js";
import { connectionAttempts, requestExpiredCleanups } from "./connection-disconnect.js";
import { getSelfDeviceId } from "./device-inventory-store.js";
import { seedDevice } from "./device-approvals.test-support.js";
import { liveAgentConnection } from "./resource-access.js";

const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const day = 24 * 60 * 60_000;

describeStore("connected agent authentication lifecycle", (it) => {
  it("expires several access notices together and keeps the newer ones", async ({
    storeFixture,
  }) => {
    const { userId } = await storeFixture.createRunFixture("access-notice-expiry");
    const { database } = storeFixture;
    let now = Date.now();
    const connections = new AgentConnectionStore(database, () => new Date(now));
    const add = async () =>
      (
        await connections.createToken({
          userId,
          connectionId: createId("agentConnection"),
          label: "Helper",
          accessMode: "auto",
          grant: everythingAgentGrant,
          tokenHash: hash(randomUUID()),
        })
      ).connection.id;
    await add();
    await add();
    now += personalNoticeLifetimeMs - 1;
    const kept = await add();
    const read = () =>
      database.selectFrom("agentAccessNotices").select("agentConnectionId").execute();
    expect(await read()).toHaveLength(3);
    now++;
    const newest = await add();
    expect((await read()).map((row) => row.agentConnectionId).sort()).toEqual(
      [kept, newest].sort(),
    );
  });

  it("keeps no connection that does not say what it was given", async ({ storeFixture }) => {
    const { userId } = await storeFixture.createRunFixture("connection-no-grant");
    await expect(
      sql`insert into agent_connections (id, user_id, label, client_name, access_mode, resource, expires_at)
        values (${`mcn_${randomUUID()}`}, ${userId}, 'Agent', 'Agent', 'auto', 'opensteer:mcp/any', now())`.execute(
        storeFixture.database,
      ),
    ).rejects.toThrow(/null value in column "grant"/u);
  });

  it("saves a grant as it is sent: a list left out means what a grant says by that", async ({
    storeFixture,
  }) => {
    const { userId } = await storeFixture.createRunFixture("connection-grant");
    const { database } = storeFixture;
    const mac = createId("device");
    await seedDevice(database, { id: mac, ownerUserId: userId, name: "Mac" });
    const connections = new AgentConnectionStore(database);
    const calendar = { kind: "plugin", target: { kind: "installed", pluginId: "calendar" } };
    const grant = (terms: object, files?: string[]): AgentGrant =>
      AgentGrantSchema.parse({
        scope: "selected",
        tasks: true,
        resources: [{ ...calendar, ...terms }],
        ...(files ? { files } : {}),
      });
    const account = { accountId: "acc_private", access: "read", tools: ["list"] };
    const limited = { access: "read", tools: ["list", "save"], accounts: [account] };
    const created = await connections.create({
      userId,
      label: "Calendar",
      clientName: "Calendar",
      accessMode: "full-access",
      resource: "http://localhost/mcp",
      expiresAt: new Date(Date.now() + 60_000),
      grant: grant(limited, [mac]),
    });
    await connections.connect(created.id, { accessHash: `hash-${created.id}` });
    let revision = 1;
    const save = async (sent: AgentGrant) => {
      const { connection, narrowed } = await connections.update(userId, {
        connectionId: created.id,
        expectedRevision: revision,
        grant: sent,
      });
      revision = connection.grantRevision!;
      const [stored] = await connections.list(userId, { ids: [created.id] });
      expect(stored!.grant).toEqual(sent);
      return narrowed;
    };
    // The last computer's files taken away.
    expect(await save(grant(limited))).toBe(true);
    // Read-only with chosen tools, then wider with the same ones.
    expect(await save(grant({ ...limited, access: "read-write", accounts: undefined }))).toBe(
      false,
    );
    // All tools again.
    expect(await save(grant({ access: "read-write" }))).toBe(false);
    // Limited anew, and from there every account and every tool at once.
    expect(await save(grant({ ...limited, access: "read-write" }))).toBe(true);
    expect(await save(grant({ access: "read-write" }))).toBe(false);
  });
  it("cancels a blocked last-used update and returns its database checkout", async ({
    storeFixture,
  }) => {
    const f = await storeFixture.createRunFixture("connection-auth-cancel");
    const { database } = await ownTestDatabaseProducer(storeFixture.databaseUrl, async () => {
      const database = createDatabase({
        connectionString: storeFixture.databaseUrl,
        maxConnections: 1,
      });
      return { database, close: () => database.destroy() };
    });
    const connections = new AgentConnectionStore(database);
    const connection = await connections.create({
      userId: f.userId,
      label: "Cancellation test",
      clientName: "Test",
      accessMode: "approval-required",
      grant: everythingAgentGrant,
      resource: "http://localhost/mcp",
      expiresAt: new Date(Date.now() + 60_000),
    });
    await connections.connect(connection.id, { accessHash: "test-hash" });
    const locked = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const blocker = storeFixture.database.transaction().execute(async (tx) => {
      await tx
        .selectFrom("agentConnections")
        .select("id")
        .where("id", "=", connection.id)
        .forUpdate()
        .execute();
      locked.resolve();
      await withTimeout(release.promise, 3000, {
        timeoutError: () => new Error("Authentication blocker was not released"),
      });
    });
    void blocker.catch(locked.reject);
    let authenticating: Promise<unknown> | undefined;
    try {
      await withTimeout(locked.promise, 1000, {
        timeoutError: () => new Error("Connection row was not locked"),
      });
      authenticating = withDatabaseOperationSignal(AbortSignal.timeout(100), Date.now() + 100, () =>
        connections.authenticate("test-hash"),
      );
      await expect(
        withTimeout(authenticating, 1000, {
          timeoutError: () =>
            new Error("Authentication ignored cancellation while its row was locked"),
        }),
      ).rejects.toMatchObject({ name: "TimeoutError" });
      expect(
        (
          await withTimeout(sql`select 1 as alive`.execute(database), 500, {
            timeoutError: () => new Error("Cancelled authentication retained the only checkout"),
          })
        ).rows,
      ).toEqual([{ alive: 1 }]);
    } finally {
      release.resolve();
      await withTimeout(Promise.all([blocker, authenticating?.catch(() => undefined)]), 1000, {
        timeoutError: () => new Error("Authentication did not release its database checkout"),
      });
    }
    await expect(
      withTimeout(connections.authenticate("test-hash"), 1000, {
        timeoutError: () => new Error("Authentication did not recover after cancellation"),
      }),
    ).resolves.toMatchObject({
      id: connection.id,
    });
  });

  async function signedIn(storeFixture: StoreFixture) {
    const f = await storeFixture.createRunFixture(`tokens-${crypto.randomUUID()}`);
    let now = Date.now();
    const connections = new AgentConnectionStore(storeFixture.database, () => new Date(now));
    const connection = await connections.create({
      userId: f.userId,
      label: "Agent",
      clientName: "Agent",
      accessMode: "approval-required",
      grant: everythingAgentGrant,
      resource: "http://localhost/mcp",
      clientFingerprint: hash("client"),
    });
    return {
      ...f,
      connections,
      connection,
      database: storeFixture.database,
      advance: (milliseconds: number) => {
        now += milliseconds;
      },
      now: () => new Date(now),
      refresh: (presented: string, successor: string) =>
        connections.refresh({
          presentedHash: hash(presented),
          clientFingerprint: hash("client"),
          resource: "http://localhost/mcp",
          successor: { accessHash: hash(`a:${successor}`), refreshHash: hash(`r:${successor}`) },
        }),
    };
  }

  it("never lists or admits an approval the agent did not finish, and leaves no entry after its window", async ({
    storeFixture,
  }) => {
    const t = await signedIn(storeFixture);
    expect(await t.connections.list(t.userId)).toEqual([]);
    expect(await t.connections.list(t.userId, { includeRevoked: true })).toEqual([]);
    await expect(
      liveAgentConnection(t.database, t.userId, t.connection.id, { acting: false }),
    ).rejects.toMatchObject({
      code: "forbidden",
    });
    // Its sign-in window passes: maintenance ends it with no entry for the person.
    t.advance(10 * 60_000 + 1);
    expect(await t.connections.connect(t.connection.id, { accessHash: hash("late") })).toBe(false);
    await requestExpiredCleanups(t.database, t.now());
    expect(
      await t.database
        .selectFrom("agentConnections")
        .select(["removedAt", "cleanupReason", "connectedAt"])
        .where("id", "=", t.connection.id)
        .executeTakeFirstOrThrow(),
    ).toEqual({ removedAt: t.now(), cleanupReason: "expired", connectedAt: null });
    expect(await t.connections.list(t.userId, { includeRevoked: true })).toEqual([]);
  });

  it("connects once, rotates its refresh token, and gives a retry the same successor for 30 seconds", async ({
    storeFixture,
  }) => {
    const t = await signedIn(storeFixture);
    expect(
      await t.connections.connect(t.connection.id, {
        accessHash: hash("a:0"),
        refreshHash: hash("r:0"),
      }),
    ).toBe(true);
    expect(await t.connections.connect(t.connection.id, { accessHash: hash("again") })).toBe(false);
    expect(await t.connections.list(t.userId)).toMatchObject([
      { id: t.connection.id, state: "active", connectedAt: t.now().toISOString() },
    ]);
    // The access token lasts an hour; the connection does not end with it.
    t.advance(60 * 60_000 + 1);
    expect(await t.connections.authenticate(hash("a:0"))).toBeNull();
    await expect(
      liveAgentConnection(t.database, t.userId, t.connection.id, { acting: false }),
    ).resolves.toMatchObject({ agentConnectionId: t.connection.id });
    expect(await t.refresh("r:0", "1")).toEqual({ kind: "rotated" });
    expect(await t.connections.authenticate(hash("a:1"))).toMatchObject({ id: t.connection.id });
    // The agent lost the answer and asks again: the same successor, nothing revoked.
    t.advance(29_000);
    expect(await t.refresh("r:0", "1")).toEqual({ kind: "retried" });
    expect(await t.connections.authenticate(hash("a:1"))).toMatchObject({ id: t.connection.id });
    // Its successor used, the old token is reuse no matter how soon.
    expect(await t.refresh("r:1", "2")).toEqual({ kind: "rotated" });
    expect(await t.refresh("r:1", "2")).toEqual({ kind: "retried" });
    expect(await t.connections.authenticate(hash("a:2"))).toMatchObject({ id: t.connection.id });
    expect(await t.refresh("r:0", "1")).toEqual({
      kind: "reused",
      userId: t.userId,
      connectionId: t.connection.id,
    });
    // An unknown token, or a known one from another client, refreshes nothing.
    expect(await t.refresh("r:never", "x")).toEqual({ kind: "invalid" });
  });

  it("revokes on a reused refresh token exactly as the person's Disconnect does, with its record", async ({
    storeFixture,
  }) => {
    const t = await signedIn(storeFixture);
    await t.connections.connect(t.connection.id, {
      accessHash: hash("a:0"),
      refreshHash: hash("r:0"),
    });
    expect(await t.refresh("r:0", "1")).toEqual({ kind: "rotated" });
    const before = await t.database
      .selectFrom("agentConnections")
      .select("grantRevision")
      .where("id", "=", t.connection.id)
      .executeTakeFirstOrThrow();
    // Outside the retry window, the token just exchanged is reuse even before its successor is.
    t.advance(30_001);
    expect(await t.refresh("r:0", "1")).toMatchObject({ kind: "reused" });
    expect(
      await t.database
        .selectFrom("agentConnections")
        .select([
          "revokedAt",
          "revokedCause",
          "grantRevision",
          "cleanupReason",
          "cleanupRequestedAt",
          "cleanupCompletedAt",
          "bridgeEndedBy",
        ])
        .where("id", "=", t.connection.id)
        .executeTakeFirstOrThrow(),
    ).toEqual({
      revokedAt: t.now(),
      revokedCause: "token-reuse",
      grantRevision: before.grantRevision + 1,
      cleanupReason: "revoked",
      cleanupRequestedAt: t.now(),
      cleanupCompletedAt: null,
      bridgeEndedBy: null,
    });
    // No token of it is kept, and none works.
    expect(
      await t.database
        .selectFrom("agentConnectionTokens")
        .select("tokenHash")
        .where("connectionId", "=", t.connection.id)
        .execute(),
    ).toEqual([]);
    expect(await t.connections.authenticate(hash("a:1"))).toBeNull();
    expect(await t.refresh("r:1", "2")).toEqual({ kind: "invalid" });
    expect(await t.connections.list(t.userId, { includeRevoked: true })).toMatchObject([
      { id: t.connection.id, state: "stopped", revokedCause: "token-reuse" },
    ]);
    // The person's own Disconnect of another connection records its cause as theirs.
    const other = await t.connections.create({
      userId: t.userId,
      label: "Other",
      clientName: "Other",
      accessMode: "approval-required",
      grant: everythingAgentGrant,
      resource: "http://localhost/mcp",
    });
    await t.connections.connect(other.id, { accessHash: hash("other") });
    expect(await t.connections.revoke(t.userId, other.id)).toBe(true);
    expect(await t.connections.list(t.userId, { includeRevoked: true })).toContainEqual(
      expect.objectContaining({ id: other.id, revokedCause: "person" }),
    );
  });

  it("moves its idle deadline on use at most every five minutes, and ends it after 90 days unused", async ({
    storeFixture,
  }) => {
    const t = await signedIn(storeFixture);
    await t.connections.connect(t.connection.id, {
      accessHash: hash("a:0"),
      refreshHash: hash("r:0"),
    });
    const row = () =>
      t.database
        .selectFrom("agentConnections")
        .select(["lastUsedAt", "expiresAt"])
        .where("id", "=", t.connection.id)
        .executeTakeFirstOrThrow();
    const connectedAt = t.now();
    expect(await row()).toEqual({
      lastUsedAt: null,
      expiresAt: new Date(connectedAt.getTime() + 90 * day),
    });
    await t.connections.authenticate(hash("a:0"));
    const first = t.now();
    expect(await row()).toEqual({
      lastUsedAt: first,
      expiresAt: new Date(first.getTime() + 90 * day),
    });
    // Within five minutes a use writes nothing.
    t.advance(4 * 60_000);
    await t.connections.authenticate(hash("a:0"));
    expect(await row()).toEqual({
      lastUsedAt: first,
      expiresAt: new Date(first.getTime() + 90 * day),
    });
    t.advance(60_000);
    await t.connections.authenticate(hash("a:0"));
    expect(await row()).toEqual({
      lastUsedAt: t.now(),
      expiresAt: new Date(t.now().getTime() + 90 * day),
    });
    // Unused for 90 days: it ends, and its refresh token with it.
    t.advance(90 * day + 1);
    expect(await t.refresh("r:0", "1")).toEqual({ kind: "invalid" });
    expect(await t.connections.list(t.userId)).toEqual([]);
    await requestExpiredCleanups(t.database, t.now());
    expect(await t.connections.list(t.userId, { includeRevoked: true })).toMatchObject([
      { id: t.connection.id, state: "stopped" },
    ]);
    expect(
      await t.database
        .selectFrom("agentConnectionTokens")
        .select("tokenHash")
        .where("connectionId", "=", t.connection.id)
        .execute(),
    ).toEqual([]);
  });

  it("reports firstUse once across simultaneous first authentications and never again after the write window", async ({
    storeFixture,
  }) => {
    const t = await signedIn(storeFixture);
    await t.connections.connect(t.connection.id, {
      accessHash: hash("a:0"),
      refreshHash: hash("r:0"),
    });
    const [first, second] = await Promise.all([
      t.connections.authenticate(hash("a:0")),
      t.connections.authenticate(hash("a:0")),
    ]);
    expect(first).not.toBeNull();
    expect(second).not.toBeNull();
    expect([first?.firstUse === true, second?.firstUse === true].filter(Boolean)).toHaveLength(1);

    // Within the five-minute write window: never reports firstUse again.
    t.advance(4 * 60_000);
    expect((await t.connections.authenticate(hash("a:0")))?.firstUse).toBeUndefined();

    // After the five-minute write window (when lastUsedAt writes again): still never firstUse.
    t.advance(60_000);
    const refreshed = await t.connections.authenticate(hash("a:0"));
    expect(refreshed?.lastUsedAt).toBe(t.now().toISOString());
    expect(refreshed?.firstUse).toBeUndefined();
  });
});

describeStore("changing a grant with covering resources", (it) => {
  async function fixture(storeFixture: StoreFixture) {
    const f = await storeFixture.startRunFixture(`grant-change-${randomUUID().slice(0, 8)}`);
    const { database } = storeFixture;
    const mac = (await getSelfDeviceId(database, f.runnerId))!;
    const otherMac = createId("device");
    await seedDevice(database, { id: otherMac, ownerUserId: f.userId, name: "Other Mac" });
    const profile = (
      await database
        .insertInto("browserProfiles")
        .values({
          archivedAt: null,
          id: createId("browserProfile"),
          name: "Work",
          ownerId: f.userId,
          homeRunnerId: f.runnerId,
          purpose: "person",
        })
        .returning("id")
        .executeTakeFirstOrThrow()
    ).id;
    const connections = new AgentConnectionStore(database);
    const grant = (...resources: readonly unknown[]) =>
      ({ scope: "selected", tasks: false, resources }) as AgentGrant;
    const created = await connections.create({
      userId: f.userId,
      label: "Covering",
      clientName: "Covering",
      accessMode: "full-access",
      resource: "http://localhost/mcp",
      expiresAt: new Date(Date.now() + 60_000),
      grant: grant({ kind: "device", deviceId: mac }),
    });
    await connections.connect(created.id, { accessHash: `hash-${created.id}` });
    const row = async () =>
      database
        .selectFrom("agentConnections")
        .select([
          "grantRevision",
          "cleanupReason",
          "cleanupMinimumGrantRevision",
          "cleanupMaximumMode",
        ])
        .where("id", "=", created.id)
        .executeTakeFirstOrThrow();
    const update = async (next: AgentGrant) =>
      connections.update(f.userId, {
        connectionId: created.id,
        expectedRevision: (await row()).grantRevision,
        grant: next,
      });
    // One direct operation in the profile the Mac covers, admitted at the grant as it stood.
    const work = await openAgentWork(database, { userId: f.userId, connectionId: created.id });
    const target = { kind: "browser-profile", profileId: profile } as const;
    const { operation } = await admitAgentOperation(database, {
      userId: f.userId,
      agentConnectionId: created.id,
      generation: work.generation,
      operationKey: `op-${randomUUID()}`,
      tool: "browser_use",
      argumentDigest: "digest",
      target: { grant: target, name: "Work", device: null },
      grantTarget: target,
      targetGeneration: null,
      grantRevision: (await row()).grantRevision,
      mode: "full-access",
      effect: "write",
      calls: "await page.goto('https://example.com')",
      agentReason: null,
    });
    const attempts = async () =>
      (await connectionAttempts(database, created.id)).map(({ kind, id }) => `${kind}:${id}`);
    return {
      f,
      database,
      mac,
      otherMac,
      profile,
      grant,
      update,
      row,
      attempts,
      operation,
      id: created.id,
    };
  }

  it("widening with a covering resource bumps the revision and stops nothing", async ({
    storeFixture,
  }) => {
    const { mac, otherMac, profile, grant, update, row, attempts } = await fixture(storeFixture);
    const before = await row();
    await expect(
      update(
        grant({ kind: "device", deviceId: mac }, { kind: "guest-browser", deviceId: otherMac }),
      ),
    ).resolves.toMatchObject({ narrowed: false });
    expect(await row()).toEqual({ ...before, grantRevision: before.grantRevision + 1 });
    expect(await attempts()).toEqual([]);
    // Named things replaced by the resource that covers them on that Mac: nothing withdrawn.
    await update(grant({ kind: "browser-profile", profileId: profile }));
    const named = await row();
    await expect(update(grant({ kind: "device", deviceId: mac }))).resolves.toMatchObject({
      narrowed: false,
    });
    expect((await row()).cleanupMinimumGrantRevision).toBe(named.cleanupMinimumGrantRevision);
  });

  it("removing a covering resource narrows: the floor moves, its work is in the Disconnect set, and what is named stays", async ({
    storeFixture,
  }) => {
    const { f, database, mac, otherMac, profile, grant, update, row, attempts, operation, id } =
      await fixture(storeFixture);
    // Another Mac's Guest browser goes; the Mac that covers the profile stays: the floor moves
    // and the operation admitted before it is in the set, but the work's profile is still
    // covered, so the agent's open work is not closed.
    await update(
      grant({ kind: "device", deviceId: mac }, { kind: "guest-browser", deviceId: otherMac }),
    );
    const widened = await row();
    await expect(update(grant({ kind: "device", deviceId: mac }))).resolves.toMatchObject({
      narrowed: true,
    });
    expect(await row()).toEqual({
      grantRevision: widened.grantRevision + 1,
      cleanupReason: "narrowed",
      cleanupMinimumGrantRevision: widened.grantRevision + 1,
      cleanupMaximumMode: "full-access",
    });
    expect(await attempts()).toEqual([`operation:${operation.id}`]);

    // The whole Mac replaced by the profile it covered, named: its apps, its Guest browser and
    // its shell go, so it narrows; the profile is named, so the open work stays out of the set.
    await update(grant({ kind: "browser-profile", profileId: profile }));
    expect((await row()).cleanupReason).toBe("narrowed");
    expect(await attempts()).toEqual([`operation:${operation.id}`]);
    const held = (await liveAgentConnection(database, f.userId, id, { acting: false })).grant;
    expect(held).toEqual(grant({ kind: "browser-profile", profileId: profile }));

    // And with nothing covering or naming the profile, the open work in it is closed too.
    await update(grant({ kind: "device-apps", deviceId: mac }));
    expect((await attempts()).sort()).toEqual(
      [`operation:${operation.id}`, `agent-work:${id}`].sort(),
    );
  });
});

describeStore("the modes a connection may hold", (it) => {
  const refused = {
    code: "bad_request",
    reason: "connection-mode-unavailable",
    message: "A connected agent can be Supervised, Auto or Full access.",
  };

  it("never gives a connected agent Auto-accept edits, at consent or on an edit", async ({
    storeFixture,
  }) => {
    const f = await storeFixture.createRunFixture("connection-modes");
    const { database } = storeFixture;
    const connections = new AgentConnectionStore(database);
    const consent = {
      userId: f.userId,
      label: "Modes",
      clientName: "Modes",
      resource: "http://localhost/mcp",
      expiresAt: new Date(Date.now() + 60_000),
      grant: { scope: "everything" },
    } as const;
    const count = async () =>
      (
        await database
          .selectFrom("agentConnections")
          .select(sql<number>`count(*)::integer`.as("count"))
          .where("userId", "=", f.userId)
          .executeTakeFirstOrThrow()
      ).count;
    const before = await count();
    await expect(
      connections.create({ ...consent, accessMode: "auto-accept-edits" }),
    ).rejects.toMatchObject(refused);
    expect(await count()).toBe(before);

    const created = await connections.create({ ...consent, accessMode: "approval-required" });
    await connections.connect(created.id, { accessHash: `hash-${created.id}` });
    const row = () =>
      database
        .selectFrom("agentConnections")
        .select(["accessMode", "grantRevision", "cleanupReason"])
        .where("id", "=", created.id)
        .executeTakeFirstOrThrow();
    const held = await row();
    await expect(
      connections.update(f.userId, {
        connectionId: created.id,
        expectedRevision: held.grantRevision,
        accessMode: "auto-accept-edits",
      }),
    ).rejects.toMatchObject(refused);
    expect(await row()).toEqual(held);
    // Each mode it may hold is still given.
    for (const accessMode of ["auto", "full-access", "approval-required"] as const) {
      await connections.update(f.userId, {
        connectionId: created.id,
        expectedRevision: (await row()).grantRevision,
        accessMode,
      });
      expect((await row()).accessMode).toBe(accessMode);
    }
  });

  it("lets a chat hold Auto-accept edits: the tasks it starts edit files without asking", async ({
    storeFixture,
  }) => {
    const { configured, fixture } = await storeFixture.createChannelDeliveryFixture("chat-modes", {
      bridge: false,
    });
    const connections = new AgentConnectionStore(storeFixture.database);
    const chat = await connections.createBridge({
      userId: fixture.userId,
      accountId: configured.account.id,
      senders: "owner",
      accessMode: "auto-accept-edits",
      grant: { scope: "selected", tasks: true, resources: [] },
    });
    expect(chat.accessMode).toBe("auto-accept-edits");
    const edited = await connections.update(fixture.userId, {
      connectionId: chat.id,
      expectedRevision: chat.grantRevision!,
      accessMode: "auto",
    });
    expect(edited.connection.accessMode).toBe("auto");
    await expect(
      connections.update(fixture.userId, {
        connectionId: chat.id,
        expectedRevision: edited.connection.grantRevision!,
        accessMode: "auto-accept-edits",
      }),
    ).resolves.toMatchObject({ connection: { accessMode: "auto-accept-edits" } });
  });
});
