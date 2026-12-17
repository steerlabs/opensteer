import {
  createIntegrationId,
  IntegrationDefinitionSchema,
  integrationDefinitionSummary,
} from "@opensteer/integration-core";
import { integrationDefinitionDigest } from "@opensteer/integration-core/digest";
import { IntegrationPlatformStore } from "./integration-platform-store.js";
import { jsonValue } from "./store-primitives.js";
import { machineAccessPolicyDefault } from "@opensteer/protocol";
import { randomUUID } from "node:crypto";
import { createId, DeviceIdSchema } from "@opensteer/core";
import { sql } from "kysely";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createDatabase } from "./connection.js";
import { cloneTestDatabase, type TestDatabase } from "./test-database.test-support.js";
import { seedPrivatePublisher } from "./private-publisher.test-support.js";
import { testRunnerDescriptor } from "./runner-fixture.test-support.js";
import { OpensteerStore } from "./store.js";

let clone: TestDatabase;
let db: ReturnType<typeof createDatabase>;
let store: OpensteerStore;
let fixture: Awaited<ReturnType<typeof seedPrivatePublisher>>;
let sessionId: ReturnType<typeof createId<"authSession">>;
beforeEach(async () => {
  clone = await cloneTestDatabase("host");
  db = createDatabase({ connectionString: clone.url });
  fixture = await seedPrivatePublisher(db);
  store = new OpensteerStore(db);
  await db
    .insertInto("personalRemoteAccess")
    .values({
      singletonKey: "personal",
      mode: "private",
      generation: 1,
      routeOrigin: "https://driver.invalid",
    })
    .onConflict((c) =>
      c
        .column("singletonKey")
        .doUpdateSet({ mode: "private", routeOrigin: "https://driver.invalid" }),
    )
    .execute();
  sessionId = createId("authSession");
  await db
    .insertInto("authSessions")
    .values({
      id: sessionId,
      userId: fixture.userId,
      token: randomUUID(),
      deviceLabel: "Test",
      userAgent: null,
      ipAddress: null,
      createdAt: new Date(),
      updatedAt: new Date(),
      lastSeenAt: new Date(),
      expiresAt: new Date(Date.now() + 60000),
      absoluteExpiresAt: new Date(Date.now() + 120000),
    })
    .execute();
});
afterEach(async () => {
  try {
    await db?.destroy();
  } finally {
    await clone?.drop();
  }
});
async function mac() {
  const runnerId = createId("runner");
  const token = randomUUID();
  await store.createRunnerEnrollment({
    allowedModules: ["browser", "integrations"],
    createdBy: fixture.userId,
    expiresAt: new Date(Date.now() + 60000),
    id: token,
    idempotencyKey: token,
    name: "Mac",
    requestFingerprint: token,
    runnerKind: "local",
    tokenHash: token,
  });
  const descriptor = {
    ...testRunnerDescriptor({
      runnerId,
      runnerKind: "local",
      name: "Mac",
      environmentId: createId("environment"),
      modules: { integrations: { platform: "darwin", screenDrivers: 1 } },
    }),
    device: { platform: "macos" as const, form: "desktop" as const, app: "opensteer" as const },
  };
  const connection = await store.enrollRunnerConnection({
    descriptor,
    enrollmentTokenHash: token,
    publicKeyPem: `test-key-${token}`,
    publicKeyFingerprint: `test-fingerprint-${token}`,
  });
  return { runnerId, generation: connection.connectionGeneration };
}
it("attaches without approval, replays exactly and fences detach/re-attach generations", async () => {
  const driver = await mac();
  const input = {
    sessionId,
    userId: fixture.userId,
    driverRunnerId: driver.runnerId,
    driverConnectionGeneration: driver.generation,
    negotiatedScreenDrivers: 1 as const,
    idempotencyKey: randomUUID(),
    target: { kind: "new" as const, name: "iPhone" },
  };
  const attached = await store.attachIphoneScreen(input);
  expect(await store.attachIphoneScreen(input)).toEqual(attached);
  expect((await store.getDevice(attached.deviceId))?.kind).toBe("phone");
  expect((await store.getDevice(attached.deviceId))?.accessPolicy.use).toBe(false);
  expect(
    await db
      .selectFrom("integrationConnections")
      .select("id")
      .where("deviceId", "=", attached.deviceId)
      .where("status", "=", "connected")
      .execute(),
  ).toEqual([]);
  const detach = {
    sessionId,
    userId: fixture.userId,
    idempotencyKey: randomUUID(),
    deviceId: attached.deviceId,
    expectedGeneration: 1,
  };
  expect(await store.detachIphoneScreen(detach)).toEqual({
    deviceId: attached.deviceId,
    generation: 2,
    remainingDrivers: 0,
  });
  expect(await store.detachIphoneScreen(detach)).toEqual({
    deviceId: attached.deviceId,
    generation: 2,
    remainingDrivers: 0,
  });
  await expect(
    store.attachIphoneScreen({
      ...input,
      idempotencyKey: randomUUID(),
      target: { kind: "existing", deviceId: attached.deviceId, expectedGeneration: 1 },
    }),
  ).rejects.toMatchObject({ code: "conflict" });
  expect(
    await store.attachIphoneScreen({
      ...input,
      idempotencyKey: randomUUID(),
      target: { kind: "existing", deviceId: attached.deviceId, expectedGeneration: 2 },
    }),
  ).toEqual({ deviceId: attached.deviceId, generation: 3 });
});
it("Runner revoke removes self but retains and detaches its screen targets; Device remove leaves Mac live", async () => {
  const driver = await mac();
  const attach = () =>
    store.attachIphoneScreen({
      sessionId,
      userId: fixture.userId,
      driverRunnerId: driver.runnerId,
      driverConnectionGeneration: driver.generation,
      negotiatedScreenDrivers: 1,
      idempotencyKey: randomUUID(),
      target: { kind: "new", name: "iPhone" },
    });
  const first = await attach();
  const second = await attach();
  const platform = new IntegrationPlatformStore(db);
  const definition = IntegrationDefinitionSchema.parse({
    adapter: "computer",
    authMethods: [{ id: "computer", kind: "computer", label: "This phone" }],
    id: "iphone-screen",
    name: "iPhone screen",
    provider: "iphone-screen",
    description: "Phone screen",
    config: {
      kind: "display",
      platforms: ["ios"],
      accessLabels: { read: "Read", readWrite: "Control" },
      accessSummaries: { read: "See", readWrite: "Control" },
      operations: [
        {
          name: "observe",
          title: "Observe",
          description: "Observe",
          effect: "read",
          inputSchema: { type: "object" },
          outputSchema: null,
        },
      ],
    },
  });
  const installationId = createIntegrationId("installation"),
    serverId = createIntegrationId("server");
  await platform.install({
    actorUserId: fixture.userId,
    requestId: randomUUID(),
    installation: {
      id: installationId,
      name: definition.id,
      title: definition.name,
      description: definition.description,
      manifest: { definition: integrationDefinitionSummary(definition) },
      provenance: { definitionId: definition.id, maintainedBy: "opensteer" },
      sourceKind: "built-in",
      trust: "built-in",
      status: "active",
      version: "test",
    },
    servers: [
      {
        id: serverId,
        name: "default",
        status: "active",
        statusDetail: null,
        connectionRequirement: { kind: "computer", definitionId: definition.id },
        transport: { type: "computer", definitionId: definition.id },
        catalog: { definitions: {}, tools: [] },
      },
    ],
  });
  const connectionIds = [];
  for (const phone of [first, second]) {
    await store.updateDeviceAccessPolicy({
      deviceId: phone.deviceId,
      ownerId: fixture.userId,
      allowDeployment: false,
      expectedRevision: 1,
      policy: { ...machineAccessPolicyDefault, use: true, browser: false, apps: true },
    });
    const result = await platform.setDeviceComputerConnection({
      deviceId: phone.deviceId,
      actorUserId: fixture.userId,
      access: "read",
      app: null,
      definitionId: definition.id,
      definitionDigest: integrationDefinitionDigest(definition),
      createIfMissing: true,
      requestId: randomUUID(),
      tools: () => [],
    });
    connectionIds.push(result.connection.id);
    await platform.createGrant({
      access: "read",
      alias: "Phone",
      connectionId: result.connection.id,
      createdBy: fixture.userId,
      ownerUserId: fixture.userId,
      installationId,
      isDefault: false,
    });
    await store.recordComputerUseStop({ deviceId: phone.deviceId, runId: fixture.runId });
  }
  const tabId = createId("tab");
  await db
    .insertInto("personalTabs")
    .values({
      id: tabId,
      ownerId: fixture.userId,
      kind: "phone",
      computerId: second.deviceId,
      title: "Phone",
      openedBy: jsonValue("person"),
    })
    .execute();
  await db
    .updateTable("authSessions")
    .set({ deviceId: await store.requireSelfDeviceId(driver.runnerId) })
    .where("id", "=", sessionId)
    .execute();

  const rename = {
    administration: {
      requestedBy: fixture.userId,
      idempotencyKey: randomUUID(),
      type: "machine.rename",
      request: { deviceId: first.deviceId, name: "Renamed iPhone" },
      authoritySource: { kind: "user-session", userId: fixture.userId },
    },
  };
  await store.renameDevice(first.deviceId, fixture.userId, "Renamed iPhone", rename);
  await store.renameDevice(first.deviceId, fixture.userId, "Renamed iPhone", rename);
  expect((await store.getDevice(first.deviceId))?.name).toBe("Renamed iPhone");
  const removal = {
    administration: {
      ...rename.administration,
      type: "machine.revoke",
      idempotencyKey: randomUUID(),
      request: { deviceId: first.deviceId },
    },
  };
  const removed = await store.removeDevice(first.deviceId, fixture.userId, removal);
  expect(await store.removeDevice(first.deviceId, fixture.userId, removal)).toEqual(removed);
  expect(removed.removedDeviceIds).toEqual([first.deviceId]);
  expect(await store.runnerForAuthentication(driver.runnerId)).toMatchObject({ revokedAt: null });
  expect(
    (
      await db
        .selectFrom("authSessions")
        .select("deviceId")
        .where("id", "=", sessionId)
        .executeTakeFirst()
    )?.deviceId,
  ).toBe(await store.requireSelfDeviceId(driver.runnerId));
  expect(
    (
      await db
        .selectFrom("integrationGrants")
        .select("status")
        .where("connectionId", "=", connectionIds[0]!)
        .executeTakeFirst()
    )?.status,
  ).toBe("revoked");
  const effects = await store.revokeRunner(driver.runnerId, fixture.userId);
  expect(effects.removedDeviceIds).toEqual([DeviceIdSchema.parse(driver.runnerId)]);
  expect(effects.detachedDeviceBindings).toEqual([
    { deviceId: second.deviceId, role: "screen", runnerId: driver.runnerId, generation: 2 },
  ]);
  expect((await store.getDevice(second.deviceId))?.removedAt).toBeNull();
  expect(await store.getSelfDeviceId(driver.runnerId)).toBeNull();
  expect(await store.activeComputerUseStops()).toEqual([
    { runId: fixture.runId, deviceId: second.deviceId },
  ]);
  expect(
    (
      await db
        .selectFrom("integrationConnections")
        .select("status")
        .where("id", "=", connectionIds[1]!)
        .executeTakeFirst()
    )?.status,
  ).toBe("connected");
  expect(
    (
      await db
        .selectFrom("integrationGrants")
        .select("status")
        .where("connectionId", "=", connectionIds[1]!)
        .executeTakeFirst()
    )?.status,
  ).toBe("active");
  expect((await store.getDevice(second.deviceId))?.accessPolicy.apps).toBe(true);
  expect(
    (
      await db
        .selectFrom("personalTabs")
        .select("closedAt")
        .where("id", "=", tabId)
        .executeTakeFirst()
    )?.closedAt,
  ).toBeNull();
});
it("requires a live owner session, current Mac generation and a supported self Device", async () => {
  const driver = await mac();
  const input = {
    sessionId,
    userId: fixture.userId,
    driverRunnerId: driver.runnerId,
    driverConnectionGeneration: driver.generation,
    negotiatedScreenDrivers: 1 as const,
    idempotencyKey: randomUUID(),
    target: { kind: "new" as const, name: "iPhone" },
  };
  await expect(
    store.attachIphoneScreen({ ...input, driverConnectionGeneration: driver.generation + 1 }),
  ).rejects.toMatchObject({ code: "forbidden" });
  await expect(
    store.attachIphoneScreen({
      ...input,
      target: {
        kind: "existing",
        deviceId: DeviceIdSchema.parse(driver.runnerId),
        expectedGeneration: 1,
      },
    }),
  ).rejects.toMatchObject({ code: "forbidden" });

  const foreign = await store.createUser("Other owner");
  await db
    .updateTable("runners")
    .set({ ownerUserId: foreign })
    .where("id", "=", driver.runnerId)
    .execute();
  await expect(store.attachIphoneScreen(input)).rejects.toMatchObject({ code: "forbidden" });
  await db
    .updateTable("runners")
    .set({
      ownerUserId: fixture.userId,
      moduleDescriptors: jsonValue({ integrations: { platform: "darwin" } }),
    })
    .where("id", "=", driver.runnerId)
    .execute();
  await expect(store.attachIphoneScreen(input)).rejects.toMatchObject({ code: "forbidden" });
  await db.deleteFrom("authSessions").where("id", "=", sessionId).execute();
  await expect(store.attachIphoneScreen(input)).rejects.toMatchObject({ code: "forbidden" });
});

it("rolls back an in-flight attach when its person session is revoked", async () => {
  const driver = await mac();
  const idempotencyKey = randomUUID();
  let attempt: Promise<unknown> | undefined;
  await using other = createDatabase({ connectionString: clone.url });
  await other.transaction().execute(async (transaction) => {
    await transaction
      .selectFrom("runners")
      .select("id")
      .where("id", "=", driver.runnerId)
      .forNoKeyUpdate()
      .executeTakeFirstOrThrow();
    attempt = store
      .attachIphoneScreen({
        sessionId,
        userId: fixture.userId,
        driverRunnerId: driver.runnerId,
        driverConnectionGeneration: driver.generation,
        negotiatedScreenDrivers: 1,
        idempotencyKey,
        target: { kind: "new", name: "Revoked attach" },
      })
      .then(
        () => null,
        (error: unknown) => error,
      );
    await vi.waitFor(
      async () => {
        const waiting = await sql<{
          count: string;
        }>`select count(*)::text from pg_stat_activity where datname=current_database() and wait_event_type='Lock' and query like '%from "runners"%'`.execute(
          db,
        );
        expect(
          Number(waiting.rows[0]!.count),
          "Attach never waited on its Runner fence",
        ).toBeGreaterThan(0);
      },
      { timeout: 3000 },
    );
    await db.deleteFrom("authSessions").where("id", "=", sessionId).execute();
  });
  expect(await attempt).toMatchObject({ code: "unauthorized" });
  expect(
    await db.selectFrom("devices").select("id").where("name", "=", "Revoked attach").execute(),
  ).toEqual([]);
  expect(
    await db
      .selectFrom("commands")
      .select("id")
      .where("idempotencyKey", "=", idempotencyKey)
      .execute(),
  ).toEqual([]);
});

it("revokes Runner-bound sessions even when the Runner has no Device", async () => {
  const driver = await mac();
  await db.deleteFrom("deviceDrivers").where("runnerId", "=", driver.runnerId).execute();
  const id = DeviceIdSchema.parse(driver.runnerId);
  const sources = db.selectFrom("integrationConnections").select("id").where("deviceId", "=", id);
  await db.deleteFrom("integrationGrants").where("connectionId", "in", sources).execute();
  await db.deleteFrom("integrationConnections").where("deviceId", "=", id).execute();
  await db.deleteFrom("devices").where("id", "=", id).execute();
  await db
    .updateTable("authSessions")
    .set({ deviceId: DeviceIdSchema.parse(driver.runnerId) })
    .where("id", "=", sessionId)
    .execute();
  const effects = await store.revokeRunner(driver.runnerId, fixture.userId);
  expect(effects.removedDeviceIds).toEqual([]);
  expect(effects.endedSessionIds).toEqual([sessionId]);
  expect(
    await db.selectFrom("authSessions").select("id").where("id", "=", sessionId).execute(),
  ).toEqual([]);
});

it("supports multiple paired Mac screen drivers per iPhone with identity-hash fencing and independent detach/removal", async () => {
  const macA = await mac();
  const macB = await mac();
  const phoneHashA = "a".repeat(64);
  const phoneHashB = "b".repeat(64);

  // Pair iPhone with Mac A (generation 1).
  const first = await store.attachIphoneScreen({
    sessionId,
    userId: fixture.userId,
    driverRunnerId: macA.runnerId,
    driverConnectionGeneration: macA.generation,
    negotiatedScreenDrivers: 1,
    identityHash: phoneHashA,
    idempotencyKey: randomUUID(),
    target: { kind: "new", name: "Roaming iPhone" },
  });
  expect(first.generation).toBe(1);

  // Reject plugging a different iPhone into Mac B while Mac A is attached.
  await expect(
    store.attachIphoneScreen({
      sessionId,
      userId: fixture.userId,
      driverRunnerId: macB.runnerId,
      driverConnectionGeneration: macB.generation,
      negotiatedScreenDrivers: 1,
      identityHash: phoneHashB,
      idempotencyKey: randomUUID(),
      target: { kind: "existing", deviceId: first.deviceId, expectedGeneration: 1 },
    }),
  ).rejects.toMatchObject({
    code: "conflict",
    reason: "different-phone",
    message: /different iPhone/i,
  });

  // Attach the same iPhone on Mac B (generation 2); Mac A stays attached at generation 1.
  const second = await store.attachIphoneScreen({
    sessionId,
    userId: fixture.userId,
    driverRunnerId: macB.runnerId,
    driverConnectionGeneration: macB.generation,
    negotiatedScreenDrivers: 1,
    identityHash: phoneHashA,
    idempotencyKey: randomUUID(),
    target: { kind: "existing", deviceId: first.deviceId, expectedGeneration: 1 },
  });
  expect(second).toEqual({ deviceId: first.deviceId, generation: 2 });
  expect(await store.listDeviceDrivers({ deviceId: first.deviceId })).toMatchObject([
    {
      deviceId: first.deviceId,
      role: "screen",
      runnerId: macA.runnerId,
      generation: 1,
      detachedAt: null,
    },
    {
      deviceId: first.deviceId,
      role: "screen",
      runnerId: macB.runnerId,
      generation: 2,
      detachedAt: null,
    },
  ]);

  // Detaching Mac A leaves Mac B attached and allocates a strictly higher generation (3).
  const detachedA = await store.detachIphoneScreen({
    sessionId,
    userId: fixture.userId,
    idempotencyKey: randomUUID(),
    deviceId: first.deviceId,
    expectedGeneration: 1,
    driverRunnerId: macA.runnerId,
  });
  expect(detachedA).toEqual({
    deviceId: first.deviceId,
    generation: 3,
    remainingDrivers: 1,
  });
  expect(await store.listDeviceDrivers({ deviceId: first.deviceId })).toMatchObject([
    {
      deviceId: first.deviceId,
      role: "screen",
      runnerId: macB.runnerId,
      generation: 2,
      detachedAt: null,
    },
  ]);

  // Re-attach Mac A using Mac B's visible attached generation (2) even though Mac A's hidden
  // detached row sits at generation 3, then revoke Mac A — Mac B must stay attached.
  const reattachedA = await store.attachIphoneScreen({
    sessionId,
    userId: fixture.userId,
    driverRunnerId: macA.runnerId,
    driverConnectionGeneration: macA.generation,
    negotiatedScreenDrivers: 1,
    identityHash: phoneHashA,
    idempotencyKey: randomUUID(),
    target: { kind: "existing", deviceId: first.deviceId, expectedGeneration: 2 },
  });
  expect(reattachedA).toEqual({ deviceId: first.deviceId, generation: 4 });

  const revokeA = await store.revokeRunner(macA.runnerId, fixture.userId);
  expect(revokeA.detachedDeviceBindings).toEqual([
    { deviceId: first.deviceId, role: "screen", runnerId: macA.runnerId, generation: 5 },
  ]);
  expect(await store.listDeviceDrivers({ deviceId: first.deviceId })).toMatchObject([
    {
      deviceId: first.deviceId,
      role: "screen",
      runnerId: macB.runnerId,
      generation: 2,
      detachedAt: null,
    },
  ]);

  // A stale generation from the already-detached Mac A (generation 4) is still rejected.
  const macC = await mac();
  await expect(
    store.attachIphoneScreen({
      sessionId,
      userId: fixture.userId,
      driverRunnerId: macC.runnerId,
      driverConnectionGeneration: macC.generation,
      negotiatedScreenDrivers: 1,
      identityHash: phoneHashA,
      idempotencyKey: randomUUID(),
      target: { kind: "existing", deviceId: first.deviceId, expectedGeneration: 4 },
    }),
  ).rejects.toMatchObject({ code: "conflict" });

  // Adding a new Mac C succeeds using Mac B's visible attached generation (2) even though revoked
  // Mac A holds hidden detached generation 5; removing the Device detaches all live drivers.
  const third = await store.attachIphoneScreen({
    sessionId,
    userId: fixture.userId,
    driverRunnerId: macC.runnerId,
    driverConnectionGeneration: macC.generation,
    negotiatedScreenDrivers: 1,
    identityHash: phoneHashA,
    idempotencyKey: randomUUID(),
    target: { kind: "existing", deviceId: first.deviceId, expectedGeneration: 2 },
  });
  expect(third.generation).toBe(6);
  const removed = await store.removeDevice(first.deviceId, fixture.userId);
  expect(removed.removedDeviceIds).toEqual([first.deviceId]);
  expect(await store.listDeviceDrivers({ deviceId: first.deviceId })).toEqual([]);
});

it("refuses adding a second Mac to a legacy Device with NULL identity hash until backfilled, and replays legacy idempotency keys across app updates", async () => {
  const macA = await mac();
  const macB = await mac();
  const macC = await mac();
  const hashA = "d".repeat(64);
  const hashOther = "e".repeat(64);

  // Legacy Device attached by an older Desktop without identityHash -> screen_identity_hash is NULL.
  const attachKey = randomUUID();
  const legacy = await store.attachIphoneScreen({
    sessionId,
    userId: fixture.userId,
    driverRunnerId: macA.runnerId,
    driverConnectionGeneration: macA.generation,
    negotiatedScreenDrivers: 1,
    idempotencyKey: attachKey,
    target: { kind: "new", name: "Legacy iPhone" },
  });
  expect((await store.getDevice(legacy.deviceId))?.screenIdentityHash).toBeNull();

  // Retrying the same idempotencyKey after Desktop updates (now carrying identityHash) replays without conflict!
  expect(
    await store.attachIphoneScreen({
      sessionId,
      userId: fixture.userId,
      driverRunnerId: macA.runnerId,
      driverConnectionGeneration: macA.generation,
      negotiatedScreenDrivers: 1,
      identityHash: hashA,
      idempotencyKey: attachKey,
      target: { kind: "new", name: "Legacy iPhone" },
    }),
  ).toEqual(legacy);

  // Adding Mac B while screen_identity_hash is still NULL MUST be refused!
  await expect(
    store.attachIphoneScreen({
      sessionId,
      userId: fixture.userId,
      driverRunnerId: macB.runnerId,
      driverConnectionGeneration: macB.generation,
      negotiatedScreenDrivers: 1,
      identityHash: hashOther,
      idempotencyKey: randomUUID(),
      target: { kind: "existing", deviceId: legacy.deviceId, expectedGeneration: 1 },
    }),
  ).rejects.toMatchObject({ code: "conflict", message: /Mac this iPhone already works with/i });

  // Wrong runner or stale generation cannot backfill the hash.
  expect(
    await store.backfillDeviceScreenIdentityHash({
      deviceId: legacy.deviceId,
      runnerId: macB.runnerId,
      generation: 1,
      identityHash: hashOther,
    }),
  ).toBe("skipped");

  // Active sole Mac A backfills the identity hash once.
  expect(
    await store.backfillDeviceScreenIdentityHash({
      deviceId: legacy.deviceId,
      runnerId: macA.runnerId,
      generation: 1,
      identityHash: hashA,
    }),
  ).toBe("updated");
  expect((await store.getDevice(legacy.deviceId))?.screenIdentityHash).toBe(hashA);
  expect(
    await store.backfillDeviceScreenIdentityHash({
      deviceId: legacy.deviceId,
      runnerId: macA.runnerId,
      generation: 1,
      identityHash: hashOther,
    }),
  ).toBe("already-set");

  // Now Mac B with the same physical iPhone succeeds, while Mac C with a different iPhone or no hash is refused.
  const second = await store.attachIphoneScreen({
    sessionId,
    userId: fixture.userId,
    driverRunnerId: macB.runnerId,
    driverConnectionGeneration: macB.generation,
    negotiatedScreenDrivers: 1,
    identityHash: hashA,
    idempotencyKey: randomUUID(),
    target: { kind: "existing", deviceId: legacy.deviceId, expectedGeneration: 1 },
  });
  expect(second).toEqual({ deviceId: legacy.deviceId, generation: 2 });
  await expect(
    store.attachIphoneScreen({
      sessionId,
      userId: fixture.userId,
      driverRunnerId: macC.runnerId,
      driverConnectionGeneration: macC.generation,
      negotiatedScreenDrivers: 1,
      identityHash: hashOther,
      idempotencyKey: randomUUID(),
      target: { kind: "existing", deviceId: legacy.deviceId, expectedGeneration: 2 },
    }),
  ).rejects.toMatchObject({
    code: "conflict",
    reason: "different-phone",
    message: /different iPhone/i,
  });
  await expect(
    store.attachIphoneScreen({
      sessionId,
      userId: fixture.userId,
      driverRunnerId: macC.runnerId,
      driverConnectionGeneration: macC.generation,
      negotiatedScreenDrivers: 1,
      idempotencyKey: randomUUID(),
      target: { kind: "existing", deviceId: legacy.deviceId, expectedGeneration: 2 },
    }),
  ).rejects.toMatchObject({ code: "conflict", message: /Update Opensteer/i });

  // Detach saved without driverRunnerId replays cleanly when retried with driverRunnerId!
  const detachKey = randomUUID();
  const detached = await store.detachIphoneScreen({
    sessionId,
    userId: fixture.userId,
    idempotencyKey: detachKey,
    deviceId: legacy.deviceId,
    expectedGeneration: 2,
  });
  expect(detached).toEqual({ deviceId: legacy.deviceId, generation: 3, remainingDrivers: 1 });
  expect(
    await store.detachIphoneScreen({
      sessionId,
      userId: fixture.userId,
      idempotencyKey: detachKey,
      deviceId: legacy.deviceId,
      expectedGeneration: 2,
      driverRunnerId: macB.runnerId,
    }),
  ).toEqual(detached);

  // Sole attach without identityHash (older Desktop re-pairing) clears stored hash to NULL
  // so a later Mac presenting the stale hash cannot bypass fencing.
  await store.detachIphoneScreen({
    sessionId,
    userId: fixture.userId,
    idempotencyKey: randomUUID(),
    deviceId: legacy.deviceId,
    expectedGeneration: 1,
    driverRunnerId: macA.runnerId,
  });
  const legacyRepair = await store.attachIphoneScreen({
    sessionId,
    userId: fixture.userId,
    driverRunnerId: macA.runnerId,
    driverConnectionGeneration: macA.generation,
    negotiatedScreenDrivers: 1,
    idempotencyKey: randomUUID(),
    target: { kind: "existing", deviceId: legacy.deviceId, expectedGeneration: 4 },
  });
  expect(legacyRepair.generation).toBe(5);
  expect((await store.getDevice(legacy.deviceId))?.screenIdentityHash).toBeNull();
  await expect(
    store.attachIphoneScreen({
      sessionId,
      userId: fixture.userId,
      driverRunnerId: macB.runnerId,
      driverConnectionGeneration: macB.generation,
      negotiatedScreenDrivers: 1,
      identityHash: hashA,
      idempotencyKey: randomUUID(),
      target: { kind: "existing", deviceId: legacy.deviceId, expectedGeneration: 5 },
    }),
  ).rejects.toMatchObject({ code: "conflict", message: /Mac this iPhone already works with/i });
});

async function iphoneApp(name = "iPhone") {
  const runnerId = createId("runner");
  const token = randomUUID();
  await store.createRunnerEnrollment({
    allowedModules: ["browser", "integrations"],
    createdBy: fixture.userId,
    deviceProfile: "iphone",
    expiresAt: new Date(Date.now() + 60000),
    id: `ren_${token}`,
    idempotencyKey: token,
    name,
    requestFingerprint: token,
    runnerKind: "local",
    tokenHash: token,
  });
  await store.enrollRunnerConnection({
    descriptor: {
      ...testRunnerDescriptor({
        runnerId,
        runnerKind: "local",
        name,
        environmentId: createId("environment"),
        modules: { integrations: { platform: "ios", protocolVersion: 2 } },
      }),
      capabilities: [],
      device: { platform: "ios" as const, form: "phone" as const },
    },
    enrollmentTokenHash: token,
    publicKeyPem: `test-key-${token}`,
    publicKeyFingerprint: `test-fingerprint-${token}`,
  });
  return DeviceIdSchema.parse(await store.requireSelfDeviceId(runnerId));
}
function screenAttach(
  driver: Awaited<ReturnType<typeof mac>>,
  target:
    | { kind: "new"; name: string }
    | { kind: "phone"; deviceId: ReturnType<typeof DeviceIdSchema.parse> },
  identityHash?: string,
) {
  return store.attachIphoneScreen({
    sessionId,
    userId: fixture.userId,
    driverRunnerId: driver.runnerId,
    driverConnectionGeneration: driver.generation,
    negotiatedScreenDrivers: 1,
    idempotencyKey: randomUUID(),
    ...(identityHash ? { identityHash } : {}),
    target,
  });
}
const udidHash = (n: number) => String(n).repeat(64).slice(0, 64);

it("lists the iPhone app's own row as a phone", async () => {
  const phone = await iphoneApp();
  expect(await store.getDevice(phone)).toMatchObject({ kind: "phone", platform: "ios" });
});

it("joins a screen to the iPhone's own row only when the person names it or its identity matches", async () => {
  const driver = await mac();
  const phone = await iphoneApp();
  // The person's only signed-in iPhone may still be another phone: a new setup is its own row.
  const plugged = await screenAttach(driver, { kind: "new", name: "iPhone screen" }, udidHash(1));
  expect(plugged.deviceId).not.toBe(phone);
  expect(await store.getDevice(phone)).toMatchObject({ screenIdentityHash: null });
  expect(await store.listDeviceDrivers({ deviceId: phone })).toEqual([
    expect.objectContaining({ role: "self" }),
  ]);
  // Set up from that iPhone's own page: the person says which phone it is, and the earlier row
  // of the same screen folds into it.
  const joined = await screenAttach(driver, { kind: "phone", deviceId: phone }, udidHash(1));
  expect(joined).toEqual({ deviceId: phone, generation: 1, mergedDeviceIds: [plugged.deviceId] });
  expect(await store.getDevice(phone)).toMatchObject({ screenIdentityHash: udidHash(1) });
  expect(
    (await store.listDeviceDrivers({ deviceId: phone })).map(({ role }) => role).sort(),
  ).toEqual(["screen", "self"]);
  // A different iPhone plugged in is not that iPhone.
  const other = await screenAttach(driver, { kind: "new", name: "Other screen" }, udidHash(2));
  expect(other.deviceId).not.toBe(phone);
  await expect(
    screenAttach(driver, { kind: "phone", deviceId: phone }, udidHash(2)),
  ).rejects.toMatchObject({ code: "conflict" });
  // A screen of a merged phone detaches as any screen does.
  expect(
    await store.detachIphoneScreen({
      sessionId,
      userId: fixture.userId,
      idempotencyKey: randomUUID(),
      deviceId: phone,
      expectedGeneration: 1,
    }),
  ).toMatchObject({ deviceId: phone, generation: 2, remainingDrivers: 0 });
});

it("keeps a new setup apart when the person has several iPhones and none is named", async () => {
  const driver = await mac();
  await iphoneApp("First");
  await iphoneApp("Second");
  const attached = await screenAttach(driver, { kind: "new", name: "iPhone screen" }, udidHash(1));
  expect(
    (await store.listDeviceDrivers({ deviceId: attached.deviceId })).map((d) => d.role),
  ).toEqual(["screen"]);
});

it("folds an earlier screen-only row into the iPhone once the join is known", async () => {
  const driver = await mac();
  // Plugged in before the app was ever signed in on it: its own row.
  const screenOnly = await screenAttach(
    driver,
    { kind: "new", name: "iPhone screen" },
    udidHash(1),
  );
  await store.updateDeviceAccessPolicy({
    deviceId: screenOnly.deviceId,
    ownerId: fixture.userId,
    allowDeployment: false,
    expectedRevision: 1,
    policy: { ...machineAccessPolicyDefault, browser: false, apps: true },
  });
  const tabId = createId("tab");
  await db
    .insertInto("personalTabs")
    .values({
      id: tabId,
      ownerId: fixture.userId,
      kind: "phone",
      computerId: screenOnly.deviceId,
      title: "Phone",
      openedBy: jsonValue("person"),
    })
    .execute();
  const approval = await approveScreen(screenOnly.deviceId);
  // A connected agent was given that screen, and only it.
  const screenGrant = {
    kind: "computer-app" as const,
    approvalId: approval,
    deviceId: screenOnly.deviceId,
    app: { kind: "phone-screen" as const, definitionId: "iphone-screen" as never },
  };
  const connectionId = `con_${randomUUID()}`;
  await db
    .insertInto("agentConnections")
    .values({
      accessMode: "approval-required",
      clientFingerprint: null,
      clientName: "screen-agent",
      consentVersion: 2,
      createdAt: new Date(),
      credential: "oauth",
      expiresAt: new Date(Date.now() + 86_400_000),
      grant: jsonValue({ scope: "selected", resources: [screenGrant] }) as never,
      id: connectionId,
      label: "Screen agent",
      lastUsedAt: null,
      resource: "https://example.test/mcp",
      revokedAt: null,
      connectedAt: new Date(),
      userId: fixture.userId,
    })
    .execute();
  const first = await iphoneApp("Phone A");
  const second = await iphoneApp("Phone B");
  // Set up from the phone's own page: the attach names the row it is for.
  const attached = await screenAttach(driver, { kind: "phone", deviceId: first }, udidHash(1));
  expect(attached).toEqual({
    deviceId: first,
    generation: 1,
    mergedDeviceIds: [screenOnly.deviceId],
  });
  expect((await store.getDevice(screenOnly.deviceId))?.removedAt).not.toBeNull();
  expect(
    await store.listDeviceDrivers({ deviceId: screenOnly.deviceId, includeDetached: false }),
  ).toEqual([]);
  const listed = await store.listDevices({
    ownerId: fixture.userId,
    includeDeployment: true,
    limit: 100,
  });
  expect(listed.devices.map(({ id }) => id)).not.toContain(screenOnly.deviceId);
  expect(listed.devices.map(({ id }) => id)).toEqual(expect.arrayContaining([first, second]));
  // The person's screen tab of that iPhone is now the phone's.
  expect(
    (
      await db
        .selectFrom("personalTabs")
        .select("computerId")
        .where("id", "=", tabId)
        .executeTakeFirstOrThrow()
    ).computerId,
  ).toBe(first);
  // The person's approval of that screen is the phone's.
  expect(
    await db
      .selectFrom("integrationConnections")
      .select(["deviceId", "status"])
      .where("id", "=", approval)
      .executeTakeFirstOrThrow(),
  ).toEqual({ deviceId: first, status: "paused" });
  // The agent's grant of that screen names it on the phone now, as exactly that screen.
  expect(
    await db
      .selectFrom("agentConnections")
      .select(["grant", "grantRevision"])
      .where("id", "=", connectionId)
      .executeTakeFirstOrThrow(),
  ).toEqual({
    grant: { scope: "selected", resources: [{ ...screenGrant, deviceId: first }] },
    grantRevision: 2,
  });
  // Removing the phone takes its connection and its screen slot together.
  const removed = await store.removeDevice(first, fixture.userId);
  expect(removed.removedDeviceIds).toEqual([first]);
  expect(await store.listDeviceDrivers({ deviceId: first })).toEqual([]);
  expect(
    (
      await db
        .selectFrom("integrationConnections")
        .select("status")
        .where("id", "=", approval)
        .executeTakeFirstOrThrow()
    ).status,
  ).toBe("revoked");
  expect(await store.runnerForAuthentication(driver.runnerId)).toMatchObject({ revokedAt: null });
});

it("adds a second Mac to a merged iPhone via existing target and rejects a different iPhone", async () => {
  const macA = await mac();
  const macB = await mac();
  const phone = await iphoneApp("Merged iPhone");
  const first = await screenAttach(macA, { kind: "phone", deviceId: phone }, udidHash(7));
  expect(first).toEqual({ deviceId: phone, generation: 1 });
  // Wrong physical iPhone plugged into Mac B is rejected even through existing target.
  await expect(
    store.attachIphoneScreen({
      sessionId,
      userId: fixture.userId,
      driverRunnerId: macB.runnerId,
      driverConnectionGeneration: macB.generation,
      negotiatedScreenDrivers: 1,
      idempotencyKey: randomUUID(),
      identityHash: udidHash(8),
      target: { kind: "existing", deviceId: phone, expectedGeneration: 1 },
    }),
  ).rejects.toMatchObject({ code: "conflict" });
  // Same physical iPhone on Mac B attaches as generation 2 alongside Mac A.
  const second = await store.attachIphoneScreen({
    sessionId,
    userId: fixture.userId,
    driverRunnerId: macB.runnerId,
    driverConnectionGeneration: macB.generation,
    negotiatedScreenDrivers: 1,
    idempotencyKey: randomUUID(),
    identityHash: udidHash(7),
    target: { kind: "existing", deviceId: phone, expectedGeneration: 1 },
  });
  expect(second).toEqual({ deviceId: phone, generation: 2 });
  const drivers = await store.listDeviceDrivers({ deviceId: phone });
  expect(
    drivers
      .filter((d) => d.role === "screen")
      .map((d) => d.runnerId)
      .sort(),
  ).toEqual([macA.runnerId, macB.runnerId].sort());
  expect(drivers.filter((d) => d.role === "self")).toHaveLength(1);
});

it("closes a folded row's phone tab when the iPhone's own row already has one", async () => {
  const driver = await mac();
  const screenOnly = await screenAttach(driver, { kind: "new", name: "Screen-only" }, udidHash(9));
  const phone = await iphoneApp("Own iPhone");
  const phoneTabId = createId("tab");
  const duplicateTabId = createId("tab");
  await db
    .insertInto("personalTabs")
    .values([
      {
        id: phoneTabId,
        ownerId: fixture.userId,
        kind: "phone",
        computerId: phone,
        title: "Own iPhone",
        openedBy: jsonValue("person"),
      },
      {
        id: duplicateTabId,
        ownerId: fixture.userId,
        kind: "phone",
        computerId: screenOnly.deviceId,
        title: "Screen-only",
        openedBy: jsonValue("person"),
      },
    ])
    .execute();
  await screenAttach(driver, { kind: "phone", deviceId: phone }, udidHash(9));
  const tabs = await db
    .selectFrom("personalTabs")
    .select(["id", "computerId", "closedAt"])
    .where("id", "in", [phoneTabId, duplicateTabId])
    .execute();
  expect(tabs.find((t) => t.id === phoneTabId)).toMatchObject({
    computerId: phone,
    closedAt: null,
  });
  expect(tabs.find((t) => t.id === duplicateTabId)?.closedAt).not.toBeNull();
});

it("revokes a merged iPhone with both self-app tools and screen approval in lock order", async () => {
  const driver = await mac();
  const phone = await iphoneApp("Dual iPhone");
  await screenAttach(driver, { kind: "phone", deviceId: phone }, udidHash(5));
  const screenApproval = await approveScreen(phone);
  const platform = new IntegrationPlatformStore(db);
  const calendarDef = IntegrationDefinitionSchema.parse({
    adapter: "computer",
    authMethods: [{ id: "computer", kind: "computer", label: "This phone" }],
    id: "apple-calendar",
    name: "Calendar",
    provider: "apple-calendar",
    description: "Calendar",
    config: {
      platforms: ["ios"],
      accessLabels: { read: "Read", readWrite: "Read and write" },
      accessSummaries: { read: "Read", readWrite: "Read and write" },
      operations: [
        {
          name: "list_calendars",
          title: "List calendars",
          description: "List calendars",
          effect: "read",
          inputSchema: { type: "object" },
          outputSchema: null,
        },
      ],
    },
  });
  await platform.install({
    actorUserId: fixture.userId,
    requestId: randomUUID(),
    installation: {
      id: createIntegrationId("installation"),
      name: calendarDef.id,
      title: calendarDef.name,
      description: calendarDef.description,
      manifest: { definition: integrationDefinitionSummary(calendarDef) },
      provenance: { definitionId: calendarDef.id, maintainedBy: "opensteer" },
      sourceKind: "built-in",
      trust: "built-in",
      status: "active",
      version: "test",
    },
    servers: [
      {
        id: createIntegrationId("server"),
        name: "default",
        status: "active",
        statusDetail: null,
        connectionRequirement: { kind: "computer", definitionId: calendarDef.id },
        transport: { type: "computer", definitionId: calendarDef.id },
        catalog: { definitions: {}, tools: [] },
      },
    ],
  });
  const selfRunnerId = (await store.listDeviceDrivers({ deviceId: phone })).find(
    (d) => d.role === "self",
  )!.runnerId;
  const { request: calSetup } = await platform.requestComputerAppSetup({
    actorUserId: fixture.userId,
    runnerId: selfRunnerId,
    access: "read",
    app: null,
    definitionId: calendarDef.id,
    definitionDigest: integrationDefinitionDigest(calendarDef),
    requiresApp: false,
  });
  const calendarApproval = (
    await platform.setComputerConnection({
      runnerId: selfRunnerId,
      actorUserId: fixture.userId,
      access: "read",
      app: null,
      definitionId: calendarDef.id,
      definitionDigest: integrationDefinitionDigest(calendarDef),
      createIfMissing: true,
      requestId: randomUUID(),
      setupRequestId: calSetup.id,
      tools: (connectionId) => [
        {
          annotations: { readOnlyHint: true },
          connectionId,
          description: "List calendars",
          id: createIntegrationId("tool"),
          inputSchema: { type: "object" },
          name: "list_calendars",
          outputSchema: null,
          status: "active",
          title: "List calendars",
        },
      ],
    })
  ).connection.id;
  // Removing the phone signs its app out and revokes both its runner-bound Calendar connection
  // (and tools) and its device-bound Screen connection in a single lock-order-safe pass. (Signing
  // the app out alone keeps a phone whose Mac still drives its screen.)
  const removed = await store.removeDevice(phone, fixture.userId);
  expect(removed.removedDeviceIds).toEqual([phone]);
  expect(removed.revokedRunnerIds).toEqual([selfRunnerId]);
  expect(removed.revokedComputerConnectionIds).toEqual(
    expect.arrayContaining([calendarApproval, screenApproval]),
  );
  expect(
    await db
      .selectFrom("integrationConnections")
      .select("id")
      .where("deviceId", "=", phone)
      .where("status", "!=", "revoked")
      .execute(),
  ).toEqual([]);
  expect(await store.listDeviceDrivers({ deviceId: phone })).toEqual([]);
  expect(await store.runnerForAuthentication(driver.runnerId)).toMatchObject({ revokedAt: null });
});

async function installIphoneScreenDefinition() {
  const platform = new IntegrationPlatformStore(db);
  const definition = IntegrationDefinitionSchema.parse({
    adapter: "computer",
    authMethods: [{ id: "computer", kind: "computer", label: "This phone" }],
    id: "iphone-screen",
    name: "iPhone screen",
    provider: "iphone-screen",
    description: "Phone screen",
    config: {
      kind: "display",
      platforms: ["ios"],
      accessLabels: { read: "Read", readWrite: "Control" },
      accessSummaries: { read: "See", readWrite: "Control" },
      operations: [
        {
          name: "observe",
          title: "Observe",
          description: "Observe",
          effect: "read",
          inputSchema: { type: "object" },
          outputSchema: null,
        },
      ],
    },
  });
  const installationId = createIntegrationId("installation"),
    serverId = createIntegrationId("server");
  await platform.install({
    actorUserId: fixture.userId,
    requestId: randomUUID(),
    installation: {
      id: installationId,
      name: definition.id,
      title: definition.name,
      description: definition.description,
      manifest: { definition: integrationDefinitionSummary(definition) },
      provenance: { definitionId: definition.id, maintainedBy: "opensteer" },
      sourceKind: "built-in",
      trust: "built-in",
      status: "active",
      version: "test",
    },
    servers: [
      {
        id: serverId,
        name: "default",
        status: "active",
        statusDetail: null,
        connectionRequirement: { kind: "computer", definitionId: definition.id },
        transport: { type: "computer", definitionId: definition.id },
        catalog: { definitions: {}, tools: [] },
      },
    ],
  });
  return { platform, definition };
}
async function approveScreen(deviceId: ReturnType<typeof DeviceIdSchema.parse>) {
  const { platform, definition } = await installIphoneScreenDefinition();
  return (
    await platform.setDeviceComputerConnection({
      deviceId,
      actorUserId: fixture.userId,
      access: "read",
      app: null,
      definitionId: definition.id,
      definitionDigest: integrationDefinitionDigest(definition),
      createIfMissing: true,
      requestId: randomUUID(),
      tools: () => [],
    })
  ).connection.id;
}

it("asks the person present for a new or raised screen approval, never for a lower one", async () => {
  const driver = await mac();
  const screen = await screenAttach(driver, { kind: "new", name: "iPhone screen" }, udidHash(3));
  const { platform, definition } = await installIphoneScreenDefinition();
  const widens = vi.fn(async () => undefined);
  const set = (access: "read" | "read-write", confirm = widens) =>
    platform.setDeviceComputerConnection({
      deviceId: screen.deviceId,
      actorUserId: fixture.userId,
      access,
      app: null,
      definitionId: definition.id,
      definitionDigest: integrationDefinitionDigest(definition),
      createIfMissing: true,
      requestId: randomUUID(),
      tools: () => [],
      widens: confirm,
    });
  await set("read");
  expect(widens).toHaveBeenCalledTimes(1);
  await set("read-write");
  expect(widens).toHaveBeenCalledTimes(2);
  await set("read");
  await set("read");
  expect(widens).toHaveBeenCalledTimes(2);
  // Not confirmed: nothing is written.
  const refuse = vi.fn(async () => {
    throw new Error("Confirm it’s you to continue.");
  });
  await expect(set("read-write", refuse)).rejects.toThrow("Confirm");
  expect(
    await db
      .selectFrom("integrationConnections")
      .select("computerAccess")
      .where("integrationDefinitionId", "=", definition.id)
      .where("status", "!=", "revoked")
      .execute(),
  ).toEqual([{ computerAccess: "read" }]);
});

async function screenAgent(resources: readonly unknown[]) {
  const connectionId = `con_${randomUUID()}`;
  await db
    .insertInto("agentConnections")
    .values({
      accessMode: "approval-required",
      clientFingerprint: null,
      clientName: "screen-agent",
      consentVersion: 2,
      createdAt: new Date(),
      credential: "oauth",
      expiresAt: new Date(Date.now() + 86_400_000),
      grant: jsonValue({ scope: "selected", resources }) as never,
      id: connectionId,
      label: "Screen agent",
      lastUsedAt: null,
      resource: "https://example.test/mcp",
      revokedAt: null,
      connectedAt: new Date(),
      userId: fixture.userId,
    })
    .execute();
  const read = () =>
    db
      .selectFrom("agentConnections")
      .select(["grant", "grantRevision"])
      .where("id", "=", connectionId)
      .executeTakeFirstOrThrow();
  return read;
}
const phoneScreenGrant = (
  approvalId: string,
  deviceId: ReturnType<typeof DeviceIdSchema.parse>,
) => ({
  kind: "computer-app" as const,
  approvalId,
  deviceId,
  app: { kind: "phone-screen" as const, definitionId: "iphone-screen" as never },
});

it("refuses to fold a screen-only row set up again while another iPhone is plugged in", async () => {
  const driver = await mac();
  // Screen-only row A, of the iPhone whose identity is 1, approved and granted to an agent.
  const a = await screenAttach(driver, { kind: "new", name: "Phone A screen" }, udidHash(1));
  const approvalA = await approveScreen(a.deviceId);
  const grantOfA = phoneScreenGrant(approvalA, a.deviceId);
  const readGrant = await screenAgent([grantOfA]);
  // The iPhone app B, whose screen (identity 2) is set up on its own row.
  const b = await iphoneApp("Phone B");
  await screenAttach(driver, { kind: "phone", deviceId: b }, udidHash(2));
  // "Set up again" on A with B plugged in: B is chosen by identity, but A is not B.
  await expect(
    store.attachIphoneScreen({
      sessionId,
      userId: fixture.userId,
      driverRunnerId: driver.runnerId,
      driverConnectionGeneration: driver.generation,
      negotiatedScreenDrivers: 1,
      idempotencyKey: randomUUID(),
      identityHash: udidHash(2),
      target: { kind: "existing", deviceId: a.deviceId, expectedGeneration: a.generation },
    }),
  ).rejects.toMatchObject({ code: "conflict" });
  // Both phones, A's approval and the agent's grant of it stay as they were.
  expect((await store.getDevice(a.deviceId))?.removedAt).toBeNull();
  expect((await store.getDevice(b))?.removedAt).toBeNull();
  expect(
    await db
      .selectFrom("integrationConnections")
      .select(["deviceId", "status"])
      .where("id", "=", approvalA)
      .executeTakeFirstOrThrow(),
  ).toEqual({ deviceId: a.deviceId, status: "paused" });
  expect(await readGrant()).toEqual({
    grant: { scope: "selected", resources: [grantOfA] },
    grantRevision: 1,
  });
});

it("refuses to set up a screen-only row again with a different iPhone, nothing folding", async () => {
  const driver = await mac();
  // Screen-only row A, of the iPhone whose identity is 1, approved and granted to an agent.
  const a = await screenAttach(driver, { kind: "new", name: "Phone A screen" }, udidHash(1));
  const approvalA = await approveScreen(a.deviceId);
  const grantOfA = phoneScreenGrant(approvalA, a.deviceId);
  const readGrant = await screenAgent([grantOfA]);
  // Its driver detaches.
  const detached = await store.detachIphoneScreen({
    sessionId,
    userId: fixture.userId,
    idempotencyKey: randomUUID(),
    deviceId: a.deviceId,
    expectedGeneration: a.generation,
  });
  // "Set up again" on A with iPhone B plugged in; B has no row of its own, so nothing folds.
  await expect(
    store.attachIphoneScreen({
      sessionId,
      userId: fixture.userId,
      driverRunnerId: driver.runnerId,
      driverConnectionGeneration: driver.generation,
      negotiatedScreenDrivers: 1,
      idempotencyKey: randomUUID(),
      identityHash: udidHash(2),
      target: { kind: "existing", deviceId: a.deviceId, expectedGeneration: detached.generation },
    }),
  ).rejects.toMatchObject({
    code: "conflict",
    message: "A different iPhone is connected. Plug in Phone A screen to set up its screen.",
  });
  expect(await store.getDevice(a.deviceId)).toMatchObject({
    screenIdentityHash: udidHash(1),
    removedAt: null,
  });
  expect(await readGrant()).toEqual({
    grant: { scope: "selected", resources: [grantOfA] },
    grantRevision: 1,
  });
  // The same iPhone sets it up again.
  expect(
    await store.attachIphoneScreen({
      sessionId,
      userId: fixture.userId,
      driverRunnerId: driver.runnerId,
      driverConnectionGeneration: driver.generation,
      negotiatedScreenDrivers: 1,
      idempotencyKey: randomUUID(),
      identityHash: udidHash(1),
      target: { kind: "existing", deviceId: a.deviceId, expectedGeneration: detached.generation },
    }),
  ).toEqual({ deviceId: a.deviceId, generation: detached.generation + 1 });
});

it("a fold never lets a grant reach more of the iPhone's screen than the folded approval gave", async () => {
  const driver = await mac();
  const switchOn = (deviceId: ReturnType<typeof DeviceIdSchema.parse>, on: boolean) =>
    db
      .updateTable("devices")
      .set({
        accessPolicy: jsonValue({ ...machineAccessPolicyDefault, use: on, apps: true }) as never,
      })
      .where("id", "=", deviceId)
      .execute();
  const fold = async (
    n: number,
    from: { access: "read" | "read-write"; blocked?: boolean; off?: boolean },
    into: "read" | "read-write",
    phoneOff = false,
  ) => {
    // The iPhone's own row with a screen set up by an older Mac app (no identity) and approved.
    const phone = await iphoneApp(`Phone ${n}`);
    await screenAttach(driver, { kind: "phone", deviceId: phone });
    const intoApproval = await approveScreen(phone);
    await db
      .updateTable("integrationConnections")
      .set({ computerAccess: into })
      .where("id", "=", intoApproval)
      .execute();
    // The same screen set up as its own row, approved there.
    const screenOnly = await screenAttach(
      driver,
      { kind: "new", name: `Screen ${n}` },
      udidHash(n),
    );
    const fromApproval = await approveScreen(screenOnly.deviceId);
    await db
      .updateTable("integrationConnections")
      .set({
        computerAccess: from.access,
        ...(from.blocked ? { computerRule: "refuse" as const, status: "paused" as const } : {}),
      })
      .where("id", "=", fromApproval)
      .execute();
    // "Let agents use" with its Screen allowed is on for the phone, and for the screen-only row
    // unless the person turned it off there.
    await switchOn(phone, !phoneOff);
    await switchOn(screenOnly.deviceId, !from.off);
    const readGrant = await screenAgent([phoneScreenGrant(fromApproval, screenOnly.deviceId)]);
    expect(await screenAttach(driver, { kind: "phone", deviceId: phone }, udidHash(n))).toEqual({
      deviceId: phone,
      generation: 2,
      mergedDeviceIds: [screenOnly.deviceId],
    });
    return { readGrant, phone, intoApproval };
  };
  // Seeing only, onto a phone approval that allows input: the agent asks again.
  const widened = await fold(3, { access: "read" }, "read-write");
  expect(await widened.readGrant()).toEqual({
    grant: { scope: "selected", resources: [] },
    grantRevision: 2,
  });
  // A blocked approval gave nothing; it never becomes a usable one.
  const blocked = await fold(4, { access: "read-write", blocked: true }, "read");
  expect(await blocked.readGrant()).toEqual({
    grant: { scope: "selected", resources: [] },
    grantRevision: 2,
  });
  // Nor when the phone's switch is off for now: turning it on again must not hand the agent a
  // screen it was blocked from.
  const blockedOntoOff = await fold(7, { access: "read-write", blocked: true }, "read", true);
  expect(await blockedOntoOff.readGrant()).toEqual({
    grant: { scope: "selected", resources: [] },
    grantRevision: 2,
  });
  // "Let agents use" off on the screen-only row gave nothing: the same level on a phone whose
  // switch is on would give the agent the screen again, so the agent asks again.
  const switchedOff = await fold(6, { access: "read", off: true }, "read");
  expect(await switchedOff.readGrant()).toEqual({
    grant: { scope: "selected", resources: [] },
    grantRevision: 2,
  });
  // Input onto seeing only narrows: the grant follows the screen.
  const narrowed = await fold(5, { access: "read-write" }, "read");
  expect(await narrowed.readGrant()).toEqual({
    grant: {
      scope: "selected",
      resources: [phoneScreenGrant(narrowed.intoApproval, narrowed.phone)],
    },
    grantRevision: 2,
  });
});

it("moves a folded screen's approval to an iPhone that has none only when it gives no more there", async () => {
  const driver = await mac();
  const letAgentsUse = (deviceId: ReturnType<typeof DeviceIdSchema.parse>, on: boolean) =>
    db
      .updateTable("devices")
      .set({
        accessPolicy: jsonValue({ ...machineAccessPolicyDefault, use: on, apps: true }) as never,
      })
      .where("id", "=", deviceId)
      .execute();
  const fold = async (n: number, screenRowOn: boolean) => {
    // The iPhone's own row, its screen set up by an older Mac app and never approved for agents.
    const phone = await iphoneApp(`Bare phone ${n}`);
    await screenAttach(driver, { kind: "phone", deviceId: phone });
    // The same screen set up as its own row and approved there for input.
    const screenOnly = await screenAttach(
      driver,
      { kind: "new", name: `Bare screen ${n}` },
      udidHash(n),
    );
    const approval = await approveScreen(screenOnly.deviceId);
    await db
      .updateTable("integrationConnections")
      .set({ computerAccess: "read-write" })
      .where("id", "=", approval)
      .execute();
    await letAgentsUse(phone, true);
    await letAgentsUse(screenOnly.deviceId, screenRowOn);
    // An agent granted the whole screen-only row: its screen is all that row has.
    const readGrant = await screenAgent([{ kind: "device", deviceId: screenOnly.deviceId }]);
    expect(
      await screenAttach(driver, { kind: "phone", deviceId: phone }, udidHash(n)),
    ).toMatchObject({ deviceId: phone, mergedDeviceIds: [screenOnly.deviceId] });
    const row = await db
      .selectFrom("integrationConnections")
      .select(["deviceId", "status"])
      .where("id", "=", approval)
      .executeTakeFirstOrThrow();
    return { phone, screenOnly: screenOnly.deviceId, approval, row, readGrant };
  };
  // Both switches on: the approval gives on the phone what it gave, so it moves, and the grant of
  // the whole row becomes a grant of that one screen, never of the whole iPhone.
  const same = await fold(8, true);
  expect(same.row).toEqual({ deviceId: same.phone, status: "connected" });
  expect(await same.readGrant()).toEqual({
    grant: { scope: "selected", resources: [phoneScreenGrant(same.approval, same.phone)] },
    grantRevision: 2,
  });
  // "Let agents use" was off on the screen-only row, so its approval gave agents nothing. Moved
  // under the phone's switch it would start working for every agent the phone admits: it stays
  // with its row and is revoked, the grant is dropped, and an agent asks again.
  const off = await fold(9, false);
  expect(off.row).toEqual({ deviceId: off.screenOnly, status: "revoked" });
  expect(await off.readGrant()).toEqual({
    grant: { scope: "selected", resources: [] },
    grantRevision: 2,
  });
  expect(
    await db
      .selectFrom("integrationConnections")
      .select("id")
      .where("deviceId", "=", off.phone)
      .where("integrationDefinitionId", "=", "iphone-screen")
      .where("status", "!=", "revoked")
      .execute(),
  ).toEqual([]);
});
