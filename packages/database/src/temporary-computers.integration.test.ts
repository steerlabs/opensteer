import { createHash, generateKeyPairSync, randomUUID } from "node:crypto";
import { createId, type RunnerId, type UserId } from "@opensteer/core";
import { sql } from "kysely";
import { withTimeout } from "@opensteer/shared/withTimeout";
import { expect, vi } from "vitest";
import { personalComputerGrant, phoneRunnerGrant } from "./runner-store.js";
import { testRunnerDescriptor } from "./runner-fixture.test-support.js";
import {
  describeStore,
  enrollTestRunner,
  type StoreFixture,
} from "./store.integration.test-support.js";
import { TEMPORARY_COMPUTERS_SQL } from "./temporary-computers-migration.js";

describeStore("a temporary computer exists only while it is connected", (it) => {
  async function owner(storeFixture: StoreFixture): Promise<UserId> {
    const home = await storeFixture.createRunFixture(`temporary-${randomUUID().slice(0, 8)}`);
    await storeFixture.enablePersonalRemoteAccess();
    return home.userId;
  }

  function enrollment(createdBy: UserId, suffix: string, ephemeral?: boolean) {
    return {
      allowedModules: personalComputerGrant,
      createdBy,
      expiresAt: new Date(Date.now() + 60_000),
      id: `ren_${randomUUID()}`,
      idempotencyKey: `temporary-${suffix}`,
      name: `Worker ${suffix}`,
      requestFingerprint: `sha256:temporary-${suffix}-${ephemeral === true}`,
      runnerKind: "local" as const,
      tokenHash: `sha256:${createHash("sha256").update(`token-${suffix}`).digest("base64url")}`,
      ...(ephemeral === undefined ? {} : { ephemeral }),
    };
  }

  async function redeem(storeFixture: StoreFixture, tokenHash: string, runnerId: RunnerId) {
    const pair = generateKeyPairSync("ed25519");
    const descriptor = testRunnerDescriptor({
      environmentId: createId("environment"),
      name: "Worker",
      runnerId,
      runnerKind: "local",
    });
    const connection = await storeFixture.store.enrollRunnerConnection({
      descriptor,
      enrollmentTokenHash: tokenHash,
      publicKeyFingerprint: `sha256:${createHash("sha256")
        .update(pair.publicKey.export({ format: "der", type: "spki" }))
        .digest("base64url")}`,
      publicKeyPem: pair.publicKey.export({ format: "pem", type: "spki" }).toString(),
    });
    return { connection, descriptor };
  }

  it("records a temporary enrollment, and a replay asking for the other lifecycle is refused", async ({
    storeFixture,
  }) => {
    const { store, database } = storeFixture;
    const userId = await owner(storeFixture);
    const temporary = enrollment(userId, "a", true);
    await store.createRunnerEnrollment(temporary);
    await store.createRunnerEnrollment(enrollment(userId, "b"));
    const rows = await database
      .selectFrom("runnerEnrollments")
      .select(["idempotencyKey", "ephemeral"])
      .where("idempotencyKey", "in", ["temporary-a", "temporary-b"])
      .orderBy("idempotencyKey")
      .execute();
    expect(rows).toEqual([
      { idempotencyKey: "temporary-a", ephemeral: true },
      { idempotencyKey: "temporary-b", ephemeral: false },
    ]);
    // The same request again is the same enrollment; the other lifecycle is another request.
    await expect(store.createRunnerEnrollment(temporary)).resolves.toMatchObject({
      id: temporary.id,
    });
    await expect(
      store.createRunnerEnrollment({ ...temporary, ephemeral: false }),
    ).rejects.toMatchObject({ code: "conflict" });
  });

  it("lets only a computer the person connects be temporary", async ({ storeFixture }) => {
    const { store } = storeFixture;
    const userId = await owner(storeFixture);
    await expect(
      store.createRunnerEnrollment({
        ...enrollment(userId, "phone", true),
        allowedModules: phoneRunnerGrant,
      }),
    ).rejects.toMatchObject({ code: "bad_request" });
    await expect(
      store.createRunnerEnrollment({
        ...enrollment(userId, "iphone", true),
        allowedModules: phoneRunnerGrant,
        deviceProfile: "iphone",
      }),
    ).rejects.toMatchObject({ code: "bad_request" });
    await expect(
      store.createRunnerEnrollment({
        ...enrollment(userId, "service", true),
        allowedModules: ["integrations", "messaging"],
        createdBy: null,
        runnerKind: "managed",
      }),
    ).rejects.toMatchObject({ code: "bad_request" });
    await expect(
      store.createRunnerEnrollment({
        ...enrollment(userId, "main", true),
        allowedModules: ["agents", "browser"],
        createdBy: null,
        mainEnrollmentPurpose: "initial",
        runnerKind: "main",
      }),
    ).rejects.toMatchObject({ code: "bad_request" });
  });

  it("carries the lifecycle to the Runner that redeems it, on every arrival and in the list", async ({
    storeFixture,
  }) => {
    const { store, database } = storeFixture;
    const userId = await owner(storeFixture);
    const temporary = enrollment(userId, "redeem", true);
    await store.createRunnerEnrollment(temporary);
    const runnerId = createId("runner");
    const { connection, descriptor } = await redeem(storeFixture, temporary.tokenHash, runnerId);
    expect(connection.ephemeral).toBe(true);
    expect(
      (
        await database
          .selectFrom("runners")
          .select("ephemeral")
          .where("id", "=", runnerId)
          .executeTakeFirstOrThrow()
      ).ephemeral,
    ).toBe(true);
    // Coming back with its identity, it is still temporary.
    await expect(store.authenticateRunnerConnection(descriptor)).resolves.toMatchObject({
      ephemeral: true,
      runnerId,
    });

    const permanentId = createId("runner");
    await enrollTestRunner(store, {
      allowedModules: personalComputerGrant,
      createdBy: userId,
      environmentId: createId("environment"),
      name: "Laptop",
      runnerId: permanentId,
      runnerKind: "local",
      tokenSuffix: `permanent-${randomUUID()}`,
    });
    const listed = await store.listRunners({
      ids: [runnerId, permanentId],
      includeDeployment: true,
      includeOtherOwners: false,
      limit: 10,
      ownerId: userId,
    });
    expect(
      Object.fromEntries(listed.runners.map((runner) => [runner.id, runner.ephemeral])),
    ).toEqual({ [runnerId]: true, [permanentId]: false });
  });

  async function expiryAudits(storeFixture: StoreFixture, runnerId: RunnerId) {
    return storeFixture.database
      .selectFrom("securityAudit")
      .select(["action", "actorUserId", "actorSessionId", "requestId", "targetType", "metadata"])
      .where("targetId", "=", runnerId)
      .where("action", "=", "device.expired")
      .execute();
  }

  it("removes a temporary computer gone past its grace only at the generation it was gone at, recording the expiry", async ({
    storeFixture,
  }) => {
    const { store, database } = storeFixture;
    const userId = await owner(storeFixture);
    const temporary = enrollment(userId, "expiry", true);
    await store.createRunnerEnrollment(temporary);
    const runnerId = createId("runner");
    const { connection, descriptor } = await redeem(storeFixture, temporary.tokenHash, runnerId);
    const deviceId = await store.requireSelfDeviceId(runnerId);
    const gone = connection.connectionGeneration;
    // It came back after the grace began.
    const back = await store.authenticateRunnerConnection(descriptor);
    expect(back.connectionGeneration).toBe(gone + 1);

    await expect(
      store.removeDevice(deviceId, userId, { temporaryExpiry: { connectionGeneration: gone } }),
    ).rejects.toMatchObject({
      code: "conflict",
      reason: "temporary-computer-returned",
      details: { connectionGeneration: gone + 1 },
    });
    const kept = await database
      .selectFrom("runners")
      .select(["revokedAt", "connectionGeneration"])
      .where("id", "=", runnerId)
      .executeTakeFirstOrThrow();
    expect(kept).toEqual({ revokedAt: null, connectionGeneration: String(gone + 1) });
    expect(await expiryAudits(storeFixture, runnerId)).toEqual([]);

    // Gone again at the generation it now has: removed, and recorded as no person's act.
    await store.removeDevice(deviceId, userId, {
      temporaryExpiry: { connectionGeneration: gone + 1 },
    });
    const removed = await database
      .selectFrom("runners")
      .select("revokedAt")
      .where("id", "=", runnerId)
      .executeTakeFirstOrThrow();
    expect(removed.revokedAt).not.toBeNull();
    expect(await expiryAudits(storeFixture, runnerId)).toEqual([
      {
        action: "device.expired",
        actorUserId: null,
        actorSessionId: null,
        requestId: null,
        targetType: "device",
        metadata: { by: "temporary-computer-expiry" },
      },
    ]);
    // An expiry of one already removed is not a removal replayed.
    await expect(
      store.removeDevice(deviceId, userId, {
        temporaryExpiry: { connectionGeneration: gone + 2 },
      }),
    ).rejects.toMatchObject({ code: "not_found" });
    expect(await expiryAudits(storeFixture, runnerId)).toHaveLength(1);
  });

  it("refuses an expiry whose Runner arrives while the removal waits to revoke it", async ({
    storeFixture,
  }) => {
    const { store, database } = storeFixture;
    const userId = await owner(storeFixture);
    const temporary = enrollment(userId, "arrival", true);
    await store.createRunnerEnrollment(temporary);
    const runnerId = createId("runner");
    const { connection } = await redeem(storeFixture, temporary.tokenHash, runnerId);
    const deviceId = await store.requireSelfDeviceId(runnerId);
    const gone = connection.connectionGeneration;
    // An arrival holds the Runner's row, as the authentication that moves its generation does,
    // while the removal reaches the point where it revokes.
    let arrive!: () => void;
    const arrived = new Promise<void>((resolve) => (arrive = resolve));
    let holding!: () => void;
    const held = new Promise<void>((resolve) => (holding = resolve));
    const arrival = database.transaction().execute(async (transaction) => {
      await transaction
        .updateTable("runners")
        .set({ connectionGeneration: sql`connection_generation + 1` })
        .where("id", "=", runnerId)
        .execute();
      holding();
      await withTimeout(arrived, 10_000, {
        timeoutError: () => new Error("The arrival was never let through"),
      });
    });
    await withTimeout(held, 5_000, {
      timeoutError: () => new Error("The arrival never held the Runner's row"),
    });
    const removal = store.removeDevice(deviceId, userId, {
      temporaryExpiry: { connectionGeneration: gone },
    });
    const outcome = removal.then(
      () => "removed",
      (error: unknown) => error,
    );
    // The removal waits on the arrival's row lock, then sees the generation it moved on.
    await vi.waitFor(
      async () => {
        const { rows } = await sql<{ waiting: number }>`select count(*)::integer as waiting
          from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`.execute(
          database,
        );
        expect(
          rows[0]!.waiting,
          "The removal never reached the Runner's row",
        ).toBeGreaterThanOrEqual(1);
      },
      { timeout: 5_000 },
    );
    arrive();
    await arrival;
    expect(await outcome).toMatchObject({
      code: "conflict",
      reason: "temporary-computer-returned",
    });
    const kept = await database
      .selectFrom("runners")
      .select("revokedAt")
      .where("id", "=", runnerId)
      .executeTakeFirstOrThrow();
    expect(kept.revokedAt).toBeNull();
    expect(await expiryAudits(storeFixture, runnerId)).toEqual([]);
  });

  it("adds the lifecycle to an existing Home with everything already there permanent", async ({
    storeFixture,
  }) => {
    const { store, database } = storeFixture;
    const userId = await owner(storeFixture);
    const runnerId = createId("runner");
    await enrollTestRunner(store, {
      allowedModules: personalComputerGrant,
      createdBy: userId,
      environmentId: createId("environment"),
      name: "Laptop",
      runnerId,
      runnerKind: "local",
      tokenSuffix: `migration-${randomUUID()}`,
    });
    await store.createRunnerEnrollment(enrollment(userId, "pending"));
    // As a release before this one left them, then migrated.
    await sql`alter table runners drop column ephemeral`.execute(database);
    await sql`alter table runner_enrollments drop column ephemeral`.execute(database);
    await sql.raw(TEMPORARY_COMPUTERS_SQL).execute(database);
    const columns = await sql<{ table: string; nullable: string; fallback: string }>`
      select table_name as table, is_nullable as nullable, column_default as fallback
      from information_schema.columns
      where column_name = 'ephemeral' and table_name in ('runners', 'runner_enrollments')
      order by table_name
    `.execute(database);
    expect(columns.rows).toEqual([
      { table: "runner_enrollments", nullable: "NO", fallback: "false" },
      { table: "runners", nullable: "NO", fallback: "false" },
    ]);
    const runners = await database.selectFrom("runners").select("ephemeral").execute();
    const enrollments = await database
      .selectFrom("runnerEnrollments")
      .select("ephemeral")
      .execute();
    expect(runners.length).toBeGreaterThan(0);
    expect([...runners, ...enrollments].every((row) => row.ephemeral === false)).toBe(true);
    // Running it again changes nothing.
    await sql.raw(TEMPORARY_COMPUTERS_SQL).execute(database);
  });
});
