import { generateKeyPairSync, randomUUID, type KeyObject } from "node:crypto";
import {
  encodePresenceProof,
  presenceHeader,
  presenceInputDigest,
  type AuthenticatedSession,
  type DeviceId,
  type UserId,
} from "@opensteer/core";
import { describeStore } from "@opensteer/database/test-support/store";
import type { DatabaseSchema } from "@opensteer/database";
import type { HostApiCommand, HostApiServerContext } from "@opensteer/protocol";
import { createPresenceSignature } from "@opensteer/runner-auth";
import { expect } from "vitest";
import type { Kysely } from "kysely";
import { createPresenceCheck } from "./presence.js";

interface Bound {
  readonly database: Kysely<DatabaseSchema>;
  readonly deploymentId: string;
  readonly deviceId: DeviceId;
  readonly privateKey: KeyObject;
  readonly session: AuthenticatedSession;
}

async function newSession(
  database: Kysely<DatabaseSchema>,
  userId: UserId,
  values: { readonly deviceId?: DeviceId; readonly signedInAt?: Date } = {},
): Promise<AuthenticatedSession> {
  const id = `ses_${randomUUID()}`;
  const hour = 60 * 60_000;
  await database
    .insertInto("authSessions")
    .values({
      id: id as never,
      userId,
      token: randomUUID(),
      expiresAt: new Date(Date.now() + hour),
      absoluteExpiresAt: new Date(Date.now() + hour),
      createdAt: new Date(),
      updatedAt: new Date(),
      lastSeenAt: new Date(),
      deviceLabel: "The person's Mac",
      ipAddress: null,
      userAgent: null,
      ...(values.signedInAt ? { signedInAt: values.signedInAt } : {}),
    })
    .execute();
  if (values.deviceId)
    await database
      .updateTable("authSessions")
      .set({ deviceId: values.deviceId })
      .where("id", "=", id as never)
      .execute();
  return { id, user: { id: userId } } as unknown as AuthenticatedSession;
}

/** A session bound to a device of this Opensteer whose key the test holds. */
async function bound(storeFixture: {
  readonly database: Kysely<DatabaseSchema>;
  startRunFixture(suffix: string): Promise<{ readonly userId: UserId }>;
}): Promise<Bound> {
  const f = await storeFixture.startRunFixture(`presence-${randomUUID().slice(0, 8)}`);
  const { database } = storeFixture;
  const self = await database
    .selectFrom("deviceDrivers")
    .innerJoin("runners", "runners.id", "deviceDrivers.runnerId")
    .innerJoin("devices", "devices.id", "deviceDrivers.deviceId")
    .select(["deviceDrivers.deviceId", "deviceDrivers.runnerId"])
    .where("deviceDrivers.role", "=", "self")
    .where("deviceDrivers.detachedAt", "is", null)
    .where("devices.removedAt", "is", null)
    .where("runners.revokedAt", "is", null)
    .executeTakeFirstOrThrow();
  const keys = generateKeyPairSync("ed25519");
  await database
    .updateTable("runners")
    .set({ publicKeyPem: keys.publicKey.export({ format: "pem", type: "spki" }).toString() })
    .where("id", "=", self.runnerId)
    .execute();
  const deployment = await database
    .selectFrom("deployments")
    .select("id")
    .where("singletonKey", "=", "primary")
    .executeTakeFirstOrThrow();
  return {
    database,
    deploymentId: deployment.id,
    deviceId: self.deviceId,
    privateKey: keys.privateKey,
    session: await newSession(database, f.userId, { deviceId: self.deviceId }),
  };
}

function request(
  proof?: { readonly issuedAt: string; readonly signature: string },
  requestId: string = randomUUID(),
): Pick<HostApiServerContext, "headers" | "requestId"> {
  return {
    requestId,
    headers: proof ? { [presenceHeader]: encodePresenceProof(proof) } : {},
  };
}

function sign(
  target: Bound,
  command: HostApiCommand,
  overrides: Partial<{
    deploymentId: string;
    sessionId: string;
    command: string;
    issuedAt: string;
    input: Record<string, unknown>;
  }> = {},
) {
  const issuedAt = overrides.issuedAt ?? new Date().toISOString();
  return {
    issuedAt,
    signature: createPresenceSignature(target.privateKey, {
      deploymentId: overrides.deploymentId ?? target.deploymentId,
      sessionId: overrides.sessionId ?? target.session.id,
      command: overrides.command ?? command.type,
      inputDigest: presenceInputDigest(
        overrides.input ?? (command as unknown as Record<string, unknown>),
      ),
      issuedAt,
    }),
  };
}

const enroll = (name = "Phone") =>
  ({
    type: "runner.enrollment.createPhone",
    idempotencyKey: randomUUID(),
    name,
  }) as unknown as HostApiCommand;

const action = (target: Bound, command: HostApiCommand) => ({
  session: target.session,
  name: command.type,
  input: command as unknown as Record<string, unknown>,
});

describeStore("presence: the person proves they are at one of their own devices", (it) => {
  it("takes a proof by this session's device for exactly this command, once, for two minutes", async ({
    storeFixture,
  }) => {
    const target = await bound(storeFixture);
    const check = createPresenceCheck(target.database);
    const command = enroll();
    const proof = sign(target, command);
    const first = request(proof);
    await expect(check.require({ ...action(target, command), request: first })).resolves.toBe(
      undefined,
    );
    // The request that used it may read it again (an approval checks, then runs); no other may.
    await expect(check.require({ ...action(target, command), request: first })).resolves.toBe(
      undefined,
    );
    await expect(
      check.require({ ...action(target, command), request: request(proof) }),
    ).rejects.toMatchObject({ reason: "presence-required" });
    // The same key retried with a new key is the same change.
    await expect(
      check.require({
        ...action(target, { ...command, idempotencyKey: randomUUID() } as HostApiCommand),
        request: request(sign(target, command)),
      }),
    ).resolves.toBe(undefined);
  });

  it("refuses a proof for another command, another input, another session or Opensteer, or too old", async ({
    storeFixture,
  }) => {
    const target = await bound(storeFixture);
    const check = createPresenceCheck(target.database);
    const command = enroll();
    const refused = async (proof: { issuedAt: string; signature: string }) =>
      expect(
        check.require({ ...action(target, command), request: request(proof) }),
      ).rejects.toMatchObject({ code: "forbidden", reason: "presence-required" });
    await refused(sign(target, command, { command: "runner.enrollment.createLocal" }));
    await refused(sign(target, command, { input: { ...command, name: "Another phone" } }));
    await refused(sign(target, command, { sessionId: `ses_${randomUUID()}` }));
    await refused(sign(target, command, { deploymentId: `dep_${randomUUID()}` }));
    await refused(
      sign(target, command, { issuedAt: new Date(Date.now() - 121_000).toISOString() }),
    );
    await refused(
      sign(target, command, { issuedAt: new Date(Date.now() + 121_000).toISOString() }),
    );
    // Another key over the right transcript proves nothing.
    await refused(
      sign({ ...target, privateKey: generateKeyPairSync("ed25519").privateKey }, command),
    );
    // No proof and no recent sign-in.
    await expect(
      check.require({ ...action(target, command), request: request() }),
    ).rejects.toMatchObject({ reason: "presence-required" });
  });

  it("takes no device proof for a session bound to no device, or once the device was removed", async ({
    storeFixture,
  }) => {
    const target = await bound(storeFixture);
    const check = createPresenceCheck(target.database);
    const command = enroll();
    const unbound = await newSession(target.database, target.session.user.id);
    await expect(
      check.require({
        session: unbound,
        name: command.type,
        input: command as never,
        request: request(sign(target, command, { sessionId: unbound.id })),
      }),
    ).rejects.toMatchObject({ reason: "presence-required" });
    await target.database
      .updateTable("devices")
      .set({ removedAt: new Date() })
      .where("id", "=", target.deviceId)
      .execute();
    await expect(
      check.require({ ...action(target, command), request: request(sign(target, command)) }),
    ).rejects.toMatchObject({ reason: "presence-required" });
  });

  it("takes a sign-in of the last five minutes in place of a device", async ({ storeFixture }) => {
    const target = await bound(storeFixture);
    const check = createPresenceCheck(target.database);
    const command = enroll();
    const fresh = await newSession(target.database, target.session.user.id, {
      signedInAt: new Date(Date.now() - 60_000),
    });
    await expect(
      check.require({
        session: fresh,
        name: command.type,
        input: command as never,
        request: request(),
      }),
    ).resolves.toBe(undefined);
    const stale = await newSession(target.database, target.session.user.id, {
      signedInAt: new Date(Date.now() - 5 * 60_000 - 1_000),
    });
    await expect(
      check.require({
        session: stale,
        name: command.type,
        input: command as never,
        request: request(),
      }),
    ).rejects.toMatchObject({ reason: "presence-required" });
  });

  it("asks nothing of the device in your hand removing itself, and a proof to remove any other", async ({
    storeFixture,
  }) => {
    const target = await bound(storeFixture);
    const check = createPresenceCheck(target.database);
    const self = {
      type: "machine.revoke",
      idempotencyKey: randomUUID(),
      machineId: target.deviceId,
    } as unknown as HostApiCommand;
    await expect(
      check.require({
        ...action(target, self),
        request: request(),
        unlessOwnDevice: target.deviceId,
      }),
    ).resolves.toBe(undefined);
    const other = `dev_${randomUUID()}`;
    const removeOther = { ...self, machineId: other } as unknown as HostApiCommand;
    await expect(
      check.require({ ...action(target, removeOther), request: request(), unlessOwnDevice: other }),
    ).rejects.toMatchObject({ reason: "presence-required" });
    await expect(
      check.require({
        ...action(target, removeOther),
        request: request(sign(target, removeOther)),
        unlessOwnDevice: other,
      }),
    ).resolves.toBe(undefined);
    // A session bound to no device is never the device being removed.
    const unbound = await newSession(target.database, target.session.user.id);
    await expect(
      check.require({
        session: unbound,
        name: self.type,
        input: self as never,
        request: request(),
        unlessOwnDevice: target.deviceId,
      }),
    ).rejects.toMatchObject({ reason: "presence-required" });
  });

  it("asks for presence to sign out another device, as removing it does, and not for a plain sign-in", async ({
    storeFixture,
  }) => {
    const target = await bound(storeFixture);
    // A device other than the main computer, so signing it out removes it.
    await target.database
      .updateTable("runners")
      .set({ kind: "local" })
      .where(
        "id",
        "=",
        (
          await target.database
            .selectFrom("deviceDrivers")
            .select("runnerId")
            .where("deviceId", "=", target.deviceId)
            .where("role", "=", "self")
            .executeTakeFirstOrThrow()
        ).runnerId,
      )
      .execute();
    const check = createPresenceCheck(target.database);
    const userId = target.session.user.id as UserId;
    const onThePhone = await newSession(target.database, userId, { deviceId: target.deviceId });
    const signOut = (sessionId: string) =>
      ({
        type: "session.revoke",
        idempotencyKey: randomUUID(),
        sessionId,
      }) as unknown as HostApiCommand;
    const elsewhere = await newSession(target.database, userId);
    const fromElsewhere = (command: HostApiCommand) => ({
      session: elsewhere,
      name: command.type,
      input: command as unknown as Record<string, unknown>,
      request: request(),
      signsOut: (command as unknown as { sessionId: never }).sessionId,
    });
    // An old browser session cannot remove the phone without presence.
    await expect(check.require(fromElsewhere(signOut(onThePhone.id)))).rejects.toMatchObject({
      reason: "presence-required",
    });
    // A sign-in that removes no device needs none.
    const plain = await newSession(target.database, userId);
    await expect(check.require(fromElsewhere(signOut(plain.id)))).resolves.toBe(undefined);
    // The device in your hand signing itself out needs none either.
    const own = signOut(onThePhone.id);
    await expect(
      check.require({
        ...action(target, own),
        request: request(),
        signsOut: onThePhone.id as never,
      }),
    ).resolves.toBe(undefined);
  });
});
