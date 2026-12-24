import { createId, DeviceIdSchema } from "@opensteer/core";
import { cloneTestDatabase, type TestDatabase } from "@opensteer/database/test-support/database";
import { testRunnerDescriptor } from "@opensteer/database/test-support/store";
import {
  createDeviceLeaveSignature,
  createDeviceSessionBindingSignature,
  hashRunnerEnrollmentToken,
  runnerPublicKeyFingerprint,
} from "@opensteer/runner-auth";
import { generateKeyPairSync } from "node:crypto";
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
async function enrolled() {
  const keys = generateKeyPairSync("ed25519");
  const runnerId = createId("runner");
  const publicKeyPem = keys.publicKey.export({ format: "pem", type: "spki" }).toString();
  const enrollment = await testRpcData(
    host.origin,
    "commands.dispatch",
    {
      type: "runner.enrollment.createLocal",
      name: "Signed in Mac",
      allowedModules: ["integrations"],
      idempotencyKey: runnerId,
      access: { browser: false, apps: false, files: false },
      preparedIdentity: { runnerId, publicKeyPem },
    },
    { headers: host.ownerHeaders },
  );
  if (enrollment.type !== "runner.enrollment.createLocal") throw new Error("Expected enrollment");
  await host.store.enrollRunnerConnection({
    descriptor: testRunnerDescriptor({
      runnerId,
      runnerKind: "local",
      name: "Signed in Mac",
      environmentId: createId("environment"),
      modules: { integrations: { platform: "darwin" } },
    }),
    enrollmentTokenHash: hashRunnerEnrollmentToken(enrollment.token),
    publicKeyPem,
    publicKeyFingerprint: runnerPublicKeyFingerprint(keys.publicKey),
  });
  const device = (
    await testRpcData(host.origin, "machines.list", {}, { headers: host.ownerHeaders })
  ).machines.find((row) => row.id === runnerId)!;
  expect(device.allowedModules).toEqual([
    "agents",
    "browser",
    "integrations",
    "messaging",
    "shell",
  ]);
  expect(device.access?.policy).toMatchObject({
    use: false,
    browser: false,
    apps: true,
    reach: "nobody",
  });
  return { ...keys, runnerId };
}

it("allows the signed-in owner to turn apps on and off without signing in again", async () => {
  const { runnerId } = await enrolled();
  const deviceId = DeviceIdSchema.parse(runnerId);
  const signedIn = (at: Date) =>
    host.store.database
      .updateTable("authSessions")
      .set({ signedInAt: at })
      .where("userId", "=", host.ownerId)
      .execute();
  const access = async () => {
    const read = await host.api["resources.detail.get"]({ kind: "machine" });
    if (!read.ok || read.data.data.kind !== "machine") throw new Error("Missing devices");
    return read.data.data.machines.find(({ id }) => id === runnerId)!.access!;
  };
  const set = async (key: string, apps: boolean) =>
    host.api["commands.dispatch"]({
      type: "access.set",
      idempotencyKey: key,
      expectedRevision: String((await access()).revision),
      change: { kind: "apps", deviceId, rule: apps ? "ask" : "refuse" },
    });
  await set("apps-initially-off", false);
  // A sign-in from long ago, on a session no device can prompt for.
  await signedIn(new Date(Date.now() - 60 * 60_000));
  expect(await set("apps-on", true)).toMatchObject({ ok: true });
  expect(await set("apps-off", false)).toMatchObject({ ok: true, data: { outcome: "saved" } });
  expect((await access()).policy.apps).toBe(false);
});

it("binds the current session and signs out by removing its non-Home device after the response", async () => {
  const target = await enrolled();
  const current = (
    await testRpcData(host.origin, "sessions.list", {}, { headers: host.ownerHeaders })
  ).sessions.find((row) => row.current)!;
  const deployment = await host.store.database
    .selectFrom("deployments")
    .select("id")
    .executeTakeFirstOrThrow();
  const issuedAt = new Date().toISOString();
  await testRpcData(
    host.origin,
    "commands.dispatch",
    {
      type: "machine.session.bind",
      idempotencyKey: "bind",
      machineId: target.runnerId,
      proof: {
        issuedAt,
        signature: createDeviceSessionBindingSignature(target.privateKey, {
          deploymentId: deployment.id,
          runnerId: target.runnerId,
          sessionId: current.id,
          issuedAt,
        }),
      },
    },
    { headers: host.ownerHeaders },
  );
  const bound = await testRpcData(host.origin, "sessions.list", {}, { headers: host.ownerHeaders });
  expect(bound.sessions.find((row) => row.current)?.deviceId).toBe(target.runnerId);
  await testRpcData(host.origin, "auth.signOut", {}, { headers: host.ownerHeaders });
  expect(
    (
      await host.store.database
        .selectFrom("runners")
        .select("revokedAt")
        .where("id", "=", target.runnerId)
        .executeTakeFirstOrThrow()
    ).revokedAt,
  ).not.toBeNull();
  expect(
    await host.store.database
      .selectFrom("authSessions")
      .select("id")
      .where("id", "=", current.id)
      .executeTakeFirst(),
  ).toBeUndefined();
});

it("accepts signed leave without a session, version header or module admission and replays the tombstone", async () => {
  const target = await enrolled();
  const deployment = await host.store.database
    .selectFrom("deployments")
    .select("id")
    .executeTakeFirstOrThrow();
  const context = {
    deploymentId: deployment.id,
    runnerId: target.runnerId,
    issuedAt: new Date().toISOString(),
  };
  const proof = { ...context, signature: createDeviceLeaveSignature(target.privateKey, context) };
  for (let attempt = 0; attempt < 2; attempt++) {
    const response = await host.runtime.app.inject({
      method: "POST",
      url: "/v1/runner/leave",
      payload: proof,
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ outcome: "removed" });
  }
  const newer = await enrolled();
  const replay = await host.runtime.app.inject({
    method: "POST",
    url: "/v1/runner/leave",
    payload: { ...proof, runnerId: newer.runnerId },
  });
  expect(replay.statusCode).toBe(403);
  expect(
    (
      await host.store.database
        .selectFrom("runners")
        .select("revokedAt")
        .where("id", "=", newer.runnerId)
        .executeTakeFirstOrThrow()
    ).revokedAt,
  ).toBeNull();
});

it("reads the saved rule and admits each access change once under the current session", async () => {
  const deviceId = DeviceIdSchema.parse((await enrolled()).runnerId);
  const read = async () => {
    const view = await host.api["access.get"]({});
    if (!view.ok) throw new Error(view.error.message);
    return view.data.devices.find((d) => d.deviceId === deviceId)!;
  };
  const original = await read();
  expect(original.access).toBe("none");
  const command = {
    type: "access.set",
    change: { kind: "device", deviceId, access: "ask" },
    expectedRevision: original.revision,
    idempotencyKey: "access-on",
  } as const;
  const signedIn = (at: Date) =>
    host.store.database
      .updateTable("authSessions")
      .set({ signedInAt: at })
      .where("userId", "=", host.ownerId)
      .execute();
  await signedIn(new Date(Date.now() - 3600000));
  const saved = await host.api["commands.dispatch"](command);
  expect(saved).toMatchObject({ ok: true, data: { outcome: "saved", decision: "ask" } });
  expect(await read()).toMatchObject({
    access: "ask",
    apps: { rule: "ask" },
    files: { rule: "ask" },
  });
  expect(await host.api["commands.dispatch"](command)).toMatchObject(saved);
  expect(
    await host.api["commands.dispatch"]({ ...command, idempotencyKey: "access-stale" }),
  ).toMatchObject({ ok: true, data: { outcome: "conflict" } });
});
