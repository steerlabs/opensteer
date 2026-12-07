import { createId, DeviceIdSchema } from "@opensteer/core";
import {
  admitCommand,
  AgentConnectionStore,
  deviceConnectedNoticeLifetimeMs,
  NotificationStore,
  type NotificationTransition,
} from "@opensteer/database";
import { cloneTestDatabase, type TestDatabase } from "@opensteer/database/test-support/database";
import { testRunnerDescriptor } from "@opensteer/database/test-support/store";
import { hashRunnerEnrollmentToken, runnerPublicKeyFingerprint } from "@opensteer/runner-auth";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { afterEach, beforeEach, expect, it } from "vitest";
import {
  startPrivateMachineHost,
  type MachineAccessHost,
} from "../runtime/private-machine-host.test-support.js";
import { testRpcData } from "./test-host-api-request.js";

let clone: TestDatabase;
let host: MachineAccessHost;

beforeEach(async () => {
  clone = await cloneTestDatabase("host");
  host = await startPrivateMachineHost(clone.url, { remoteAccess: true });
});

afterEach(async () => {
  try {
    await host?.close();
  } finally {
    await clone?.drop();
  }
});

async function enrollMac(name = "Signed in Mac") {
  const keys = generateKeyPairSync("ed25519");
  const runnerId = createId("runner");
  const environmentId = createId("environment");
  const publicKeyPem = keys.publicKey.export({ format: "pem", type: "spki" }).toString();
  const enrollment = await testRpcData(
    host.origin,
    "commands.dispatch",
    {
      type: "runner.enrollment.createLocal",
      name,
      allowedModules: ["agents", "integrations"],
      idempotencyKey: runnerId,
      access: { browser: false, apps: false, files: false },
      preparedIdentity: { runnerId, publicKeyPem },
    },
    { headers: host.ownerHeaders },
  );
  if (enrollment.type !== "runner.enrollment.createLocal") throw new Error("Expected enrollment");
  await host.store.enrollRunnerConnection({
    descriptor: {
      ...testRunnerDescriptor({
        runnerId,
        runnerKind: "local",
        name,
        environmentId,
      }),
      device: { app: "opensteer", form: "laptop", platform: "macos" },
    },
    enrollmentTokenHash: hashRunnerEnrollmentToken(enrollment.token),
    publicKeyPem,
    publicKeyFingerprint: runnerPublicKeyFingerprint(keys.publicKey),
  });
  return { ...keys, runnerId, environmentId };
}

it("records one connected notice per joining Mac/phone, excludes main/agent-phone/reconnect, and lets only the person dismiss it", async () => {
  const target = await enrollMac("Tim's iMac");

  // Main computer does not produce a notice; the newly joined Mac does.
  const firstRead = await host.api["resources.detail.get"]({ kind: "machine" });
  if (!firstRead.ok || firstRead.data.data.kind !== "machine") throw new Error("Missing machines");
  expect(firstRead.data.data.notices).toEqual([
    expect.objectContaining({ deviceId: target.runnerId, name: "Tim's iMac" }),
  ]);

  // Reconnecting the same device does not create a second notice or refresh connectedAt.
  const connectedAt = firstRead.data.data.notices![0]!.connectedAt;
  await host.store.authenticateRunnerConnection({
    ...testRunnerDescriptor({
      runnerId: target.runnerId,
      runnerKind: "local",
      name: "Tim's iMac",
      environmentId: target.environmentId,
    }),
    device: { app: "opensteer", form: "laptop", platform: "macos" },
  });
  const afterReconnect = await host.api["resources.detail.get"]({ kind: "machine" });
  if (!afterReconnect.ok || afterReconnect.data.data.kind !== "machine")
    throw new Error("Missing machines");
  expect(afterReconnect.data.data.notices).toEqual([
    { deviceId: target.runnerId, name: "Tim's iMac", connectedAt },
  ]);

  // An Android Agent Phone does not record a connected-device notice.
  const agentPhoneKeys = generateKeyPairSync("ed25519");
  const agentPhoneRunnerId = createId("runner");
  const agentPhonePub = agentPhoneKeys.publicKey.export({ format: "pem", type: "spki" }).toString();
  const agentPhoneEnrollment = await testRpcData(
    host.origin,
    "commands.dispatch",
    {
      type: "runner.enrollment.createPhone",
      name: "Agent Android",
      idempotencyKey: agentPhoneRunnerId,
    },
    { headers: host.ownerHeaders },
  );
  if (agentPhoneEnrollment.type !== "runner.enrollment.createPhone")
    throw new Error("Expected phone enrollment");
  await host.store.enrollRunnerConnection({
    descriptor: {
      ...testRunnerDescriptor({
        runnerId: agentPhoneRunnerId,
        runnerKind: "local",
        name: "Agent Android",
        environmentId: createId("environment"),
        modules: {
          browser: { runtimeId: "android-browser" },
          integrations: { platform: "android" },
        },
      }),
      device: { form: "phone", platform: "android" },
    },
    enrollmentTokenHash: hashRunnerEnrollmentToken(agentPhoneEnrollment.token),
    publicKeyPem: agentPhonePub,
    publicKeyFingerprint: runnerPublicKeyFingerprint(agentPhoneKeys.publicKey),
  });
  const afterAgentPhone = await host.api["resources.detail.get"]({ kind: "machine" });
  if (!afterAgentPhone.ok || afterAgentPhone.data.data.kind !== "machine")
    throw new Error("Missing machines");
  expect(afterAgentPhone.data.data.notices?.map((n) => n.deviceId)).toEqual([target.runnerId]);

  // Notice never appears in attention / needsYou requests.
  const attention = await testRpcData(
    host.origin,
    "attention.get",
    {},
    { headers: host.ownerHeaders },
  );
  expect(attention.needsYou).toBe(0);
  const needsYou = await testRpcData(
    host.origin,
    "needsYou.get",
    {},
    { headers: host.ownerHeaders },
  );
  expect(needsYou.entries).toEqual([]);

  // NotificationStore produces a device-connected notification for the joining device.
  const notificationStore = new NotificationStore(host.store.database);
  const transition: NotificationTransition = {
    type: "deviceConnected",
    deviceId: DeviceIdSchema.parse(target.runnerId),
    ownerUserId: host.ownerId,
  };
  const decided = await notificationStore.decide(transition);
  expect(decided).toHaveLength(1);
  expect(decided[0]?.view).toMatchObject({
    kind: "device-connected",
    deviceId: target.runnerId,
    threadId: null,
    body: "Tim's iMac connected",
  });

  // Even a connected agent with scope:"everything" cannot dismiss the notice (`not_found`).
  const connections = new AgentConnectionStore(host.store.database);
  const connection = await connections.create({
    userId: host.ownerId,
    label: "Connected Agent",
    clientName: "Connected Agent",
    accessMode: "full-access",
    resource: "http://localhost/mcp",
    expiresAt: new Date(Date.now() + 60_000),
    grant: { scope: "everything" },
  });
  await connections.connect(connection.id, { accessHash: `hash-${randomUUID()}` });
  const agentDecision = await admitCommand(host.store.database, {
    ownerUserId: host.ownerId,
    subject: { kind: "connection", agentConnectionId: connection.id },
    command: {
      type: "machine.notice.dismiss",
      idempotencyKey: "agent-dismiss",
      machineId: DeviceIdSchema.parse(target.runnerId),
    },
  });
  expect(agentDecision.answer).toBe("not_found");

  // Expired notices (>7 days) are excluded from reads.
  const afterSevenDays = new Date(Date.parse(connectedAt) + deviceConnectedNoticeLifetimeMs + 1000);
  await expect(
    host.store.listDeviceConnectedNotices(host.ownerId, afterSevenDays),
  ).resolves.toEqual([]);

  // The person can dismiss it via dispatchCommand, ending it everywhere.
  const dismissed = await testRpcData(
    host.origin,
    "commands.dispatch",
    {
      type: "machine.notice.dismiss",
      idempotencyKey: "owner-dismiss",
      machineId: DeviceIdSchema.parse(target.runnerId),
    },
    { headers: host.ownerHeaders },
  );
  expect(dismissed).toEqual({ type: "machine.notice.dismiss" });
  const afterDismiss = await host.api["resources.detail.get"]({ kind: "machine" });
  if (!afterDismiss.ok || afterDismiss.data.data.kind !== "machine")
    throw new Error("Missing machines");
  expect(afterDismiss.data.data.notices).toEqual([]);
});

it("cleans up Chrome site grants, approvals, policies, notices on device removal, keeps removed name, and refuses removing the main computer", async () => {
  const target = await enrollMac("Tim's Studio");
  const deviceId = DeviceIdSchema.parse(target.runnerId);
  const envRow = await host.store.database
    .selectFrom("executionEnvironments")
    .select("id")
    .where("runnerId", "=", target.runnerId)
    .executeTakeFirstOrThrow();

  const deployment = await host.store.database
    .selectFrom("deployments")
    .select("id")
    .executeTakeFirstOrThrow();

  // Seed a Chrome browser source and an active per-site grant referencing it.
  const sourceId = createId("browserSource");
  await host.store.database
    .insertInto("browserSources")
    .values({
      id: sourceId,
      ownerId: host.ownerId,
      deviceId,
      name: "Chrome on Tim's Studio",
      tokenHash: "a".repeat(64),
      createdAt: new Date(),
      updatedAt: new Date(),
      lastSeenAt: new Date(),
      revokedAt: null,
      pairedOrigin: null,
      pairedRouteGeneration: null,
      extensionVersion: null,
      extensionInstallType: null,
      unsupportedVersionAt: null,
      pairingId: null,
    })
    .execute();
  const grantId = `bsg_${randomUUID()}`;
  await host.store.database
    .insertInto("browserSiteGrants")
    .values({
      deploymentId: deployment.id,
      id: grantId,
      ownerId: host.ownerId,
      site: "github.com",
      preferredSourceId: sourceId,
      createdAt: new Date(),
      lastSignedInAt: null,
      revokedAt: null,
    })
    .execute();

  // Seed a computer_use_policies entry for this device.
  await host.store.database
    .insertInto("computerUsePolicies")
    .values({
      deploymentId: deployment.id,
      runnerId: deviceId,
      ownerUserId: host.ownerId,
      appApproval: "automatic",
      revision: 1,
      updatedAt: new Date(),
    })
    .execute();

  // Remove the device via machine.revoke.
  await testRpcData(
    host.origin,
    "commands.dispatch",
    {
      type: "machine.revoke",
      idempotencyKey: `remove:${target.runnerId}`,
      machineId: deviceId,
    },
    { headers: host.ownerHeaders },
  );

  // Chrome browser source and its per-site grant are revoked.
  const revokedSource = await host.store.database
    .selectFrom("browserSources")
    .select("revokedAt")
    .where("id", "=", sourceId)
    .executeTakeFirstOrThrow();
  expect(revokedSource.revokedAt).not.toBeNull();
  const revokedGrant = await host.store.database
    .selectFrom("browserSiteGrants")
    .select("revokedAt")
    .where("id", "=", grantId)
    .executeTakeFirstOrThrow();
  expect(revokedGrant.revokedAt).not.toBeNull();

  // Computer use policy is deleted and device accessPolicy is cleared.
  const remainingPolicy = await host.store.database
    .selectFrom("computerUsePolicies")
    .select("runnerId")
    .where("runnerId", "=", deviceId)
    .executeTakeFirst();
  expect(remainingPolicy).toBeUndefined();
  const removedDeviceRow = await host.store.database
    .selectFrom("devices")
    .select(["accessPolicy", "removedAt"])
    .where("id", "=", deviceId)
    .executeTakeFirstOrThrow();
  expect(removedDeviceRow.removedAt).not.toBeNull();
  expect(removedDeviceRow.accessPolicy).toMatchObject({
    use: false,
    browser: false,
    apps: false,
    reach: "nobody",
    commands: false,
    forwarding: false,
  });

  // Notice ended; device is gone from live machines but named in removedDevices.
  const afterRemove = await host.api["resources.detail.get"]({ kind: "machine" });
  if (!afterRemove.ok || afterRemove.data.data.kind !== "machine")
    throw new Error("Missing machines");
  expect(afterRemove.data.data.notices).toEqual([]);
  expect(afterRemove.data.data.machines.some((m) => m.id === target.runnerId)).toBe(false);
  expect(afterRemove.data.data.removedDevices).toContainEqual(
    expect.objectContaining({
      id: deviceId,
      name: "Tim's Studio",
      runnerId: target.runnerId,
      environmentIds: [envRow.id],
    }),
  );

  // Removing the main computer is refused with the exact sentence.
  const mainDevice = afterRemove.data.data.machines.find((m) => m.kind === "home")!;
  const refuseMain = await host.api["commands.dispatch"]({
    type: "machine.revoke",
    idempotencyKey: `remove-main:${mainDevice.id}`,
    machineId: DeviceIdSchema.parse(mainDevice.id),
  });
  expect(refuseMain.ok).toBe(false);
  if (!refuseMain.ok) {
    expect(refuseMain.error.message).toBe("Change the main computer first, or sign out.");
  }
});
