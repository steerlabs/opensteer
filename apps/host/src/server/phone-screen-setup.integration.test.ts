import { generateKeyPairSync, randomBytes, randomUUID, sign, type KeyObject } from "node:crypto";
import {
  createId,
  DeviceIdSchema,
  phoneScreenProofLifetimeMs,
  phoneScreenProofTranscriptBytes,
  type DeviceId,
  type RunnerId,
} from "@opensteer/core";
import { cloneTestDatabase, type TestDatabase } from "@opensteer/database/test-support/database";
import { testRunnerDescriptor } from "@opensteer/database/test-support/store";
import type { HostApiCommand, PhoneScreenEnrollment, RunnerDescriptor } from "@opensteer/protocol";
import { hashRunnerEnrollmentToken, runnerPublicKeyFingerprint } from "@opensteer/runner-auth";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  startPrivateMachineHost,
  type MachineAccessHost,
} from "../runtime/private-machine-host.test-support.js";
import { testRpcData, testRpcRequest } from "./test-host-api-request.js";

/*
 * Screen control is something a phone has. What goes wrong otherwise, written before the code:
 * - the helper that drives an Android phone's screen becomes a second device of the same phone;
 * - setup guesses which phone is plugged in, and puts the screen on the wrong one;
 * - a proof of another person's phone, or a stale or forged one, names a phone;
 * - a retried mint is refused, or names another phone, because its proof went stale or its helper
 *   made the phone in the meantime;
 * - turning screen control off takes the app (and what agents were given of the phone) with it;
 * - removing the phone leaves its screen helper enrolled and connected.
 */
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

const dispatch = (command: Record<string, unknown>) =>
  testRpcData(host.origin, "commands.dispatch", command as HostApiCommand, {
    headers: host.ownerHeaders,
  });
async function refusal(command: Record<string, unknown>) {
  const response = await testRpcRequest(host.origin, "commands.dispatch", command as never, {
    headers: host.ownerHeaders,
  });
  expect(response.ok).toBe(false);
  return ((await response.json()) as { readonly error: unknown }).error;
}

/** Redeems a phone enrollment as `descriptor` says, with a key of its own. */
async function redeem(token: string, descriptor: (runnerId: RunnerId) => RunnerDescriptor) {
  const keys = generateKeyPairSync("ed25519");
  const runnerId = createId("runner");
  await host.store.enrollRunnerConnection({
    descriptor: descriptor(runnerId),
    enrollmentTokenHash: hashRunnerEnrollmentToken(token),
    publicKeyPem: keys.publicKey.export({ format: "pem", type: "spki" }).toString(),
    publicKeyFingerprint: runnerPublicKeyFingerprint(keys.publicKey),
  });
  return { runnerId, privateKey: keys.privateKey };
}
/** Mints a phone enrollment and redeems it as `descriptor` says. */
async function enrollPhone(
  name: string,
  descriptor: (runnerId: RunnerId) => RunnerDescriptor,
  screen?: PhoneScreenEnrollment,
) {
  const minted = await dispatch({
    type: "runner.enrollment.createPhone",
    idempotencyKey: randomUUID(),
    name,
    ...(screen ? { screen } : {}),
  });
  if (minted.type !== "runner.enrollment.createPhone") throw new Error("Expected an enrollment");
  return { ...(await redeem(minted.token, descriptor)), minted };
}
const phoneDescriptor =
  (name: string, app: boolean) =>
  (runnerId: RunnerId): RunnerDescriptor => ({
    ...testRunnerDescriptor({
      runnerId,
      runnerKind: "local",
      name,
      environmentId: createId("environment"),
      modules: { integrations: { platform: "android", protocolVersion: 4 } },
    }),
    capabilities: [],
    device: { form: "phone", platform: "android", ...(app ? { app: "opensteer" as const } : {}) },
  });
/** The Opensteer app on an Android phone. */
async function androidApp(name: string) {
  const app = await enrollPhone(name, phoneDescriptor(name, true));
  return { ...app, deviceId: await host.store.requireSelfDeviceId(app.runnerId) };
}
/** Opensteer Screen Control on a phone. */
const screenHelper = (screen?: PhoneScreenEnrollment) =>
  enrollPhone("Pixel screen", phoneDescriptor("Pixel screen", false), screen);

async function proof(runnerId: RunnerId, privateKey: KeyObject, issuedAt = new Date()) {
  const deployment = await host.store.getDeployment();
  const context = {
    deploymentId: deployment!.id,
    runnerId,
    nonce: randomBytes(16).toString("base64url"),
    issuedAt: issuedAt.toISOString(),
  };
  return {
    runnerId,
    nonce: context.nonce,
    issuedAt: context.issuedAt,
    signature: sign(null, phoneScreenProofTranscriptBytes(context), privateKey).toString(
      "base64url",
    ),
  };
}
const identity = (n: number) => String(n).repeat(64);
const drivers = async (deviceId: DeviceId) =>
  (await host.store.listDeviceDrivers({ deviceId })).map(({ role, runnerId }) => ({
    role,
    runnerId,
  }));
const screenApproval = (deviceId: DeviceId) =>
  host.store.database
    .selectFrom("integrationConnections")
    .select(["computerAccess", "status", "runnerId"])
    .where("integrationDefinitionId", "=", "android-phone")
    .where("deviceId", "=", deviceId)
    .where("status", "!=", "revoked")
    .executeTakeFirst();
const revoked = async (runnerId: RunnerId) =>
  (
    await host.store.database
      .selectFrom("runners")
      .select("revokedAt")
      .where("id", "=", runnerId)
      .executeTakeFirstOrThrow()
  ).revokedAt !== null;
/** The person's Android phones, each one device. */
const androidPhones = () => host.store.phoneDeviceIds(host.ownerId, "android");

it("sets up the screen of the phone its app proves it is, and never of another", async () => {
  const pixel = await androidApp("Pixel");
  const galaxy = await androidApp("Galaxy");
  const pixelProof = await proof(pixel.runnerId, pixel.privateKey);

  // The person picked Galaxy, and Pixel is on the cable: refused, naming the phone it is.
  expect(
    await refusal({
      type: "runner.enrollment.createPhone",
      idempotencyKey: randomUUID(),
      name: "Galaxy",
      screen: {
        target: { kind: "phone", deviceId: galaxy.deviceId },
        access: "read-write",
        proof: pixelProof,
      },
    }),
  ).toMatchObject({
    code: "conflict",
    reason: "different-phone",
    message: "The phone plugged in is Pixel. Plug in Galaxy to set up its screen.",
  });
  // A proof signed by another key, or naming another Opensteer, names nothing.
  for (const forged of [
    { ...pixelProof, nonce: randomBytes(16).toString("base64url") },
    await proof(pixel.runnerId, galaxy.privateKey),
  ])
    expect(
      await refusal({
        type: "runner.enrollment.createPhone",
        idempotencyKey: randomUUID(),
        name: "Pixel",
        screen: { target: { kind: "new" }, access: "read-write", proof: forged },
      }),
    ).toMatchObject({ code: "forbidden", message: /which phone it is/u });

  // Pixel proved, with the person choosing a new phone: the screen is Pixel's.
  const screen = {
    target: { kind: "new" as const },
    access: "read-write" as const,
    identityHash: identity(1),
    proof: pixelProof,
  };
  const helper = await screenHelper(screen);
  expect(await host.store.getRunnerHomeDeviceId(helper.runnerId)).toBe(pixel.deviceId);
  expect(await host.store.getSelfDeviceId(helper.runnerId)).toBeNull();
  expect(await drivers(pixel.deviceId)).toEqual([
    { role: "screen", runnerId: helper.runnerId },
    { role: "self", runnerId: pixel.runnerId },
  ]);
  expect(await screenApproval(pixel.deviceId)).toEqual({
    computerAccess: "read-write",
    status: "connected",
    runnerId: null,
  });
  expect(await host.store.getDevice(pixel.deviceId)).toMatchObject({
    screenIdentityHash: identity(1),
    accessPolicy: { use: true, apps: true },
  });
  // One phone is one device.
  expect([...(await androidPhones())].sort()).toEqual([pixel.deviceId, galaxy.deviceId].sort());
});

it("answers a retried mint with the enrollment it made, once its proof is stale or its phone made", async () => {
  const pixel = await androidApp("Pixel");
  // Fresh when minted, stale by the time setup retries it.
  const screen = {
    target: { kind: "phone" as const, deviceId: pixel.deviceId },
    access: "read-write" as const,
    identityHash: identity(6),
    proof: await proof(
      pixel.runnerId,
      pixel.privateKey,
      new Date(Date.now() - phoneScreenProofLifetimeMs + 3_000),
    ),
  };
  const mint = {
    type: "runner.enrollment.createPhone",
    idempotencyKey: randomUUID(),
    name: "Pixel",
    screen,
  };
  const first = await dispatch(mint);
  if (first.type !== "runner.enrollment.createPhone") throw new Error("Expected an enrollment");
  await vi.waitUntil(
    () => Date.now() - Date.parse(screen.proof.issuedAt) > phoneScreenProofLifetimeMs,
    { timeout: 10_000, interval: 100 },
  );
  expect(await dispatch(mint)).toEqual(first);
  // Asking for other access under the same key is another request.
  expect(await refusal({ ...mint, screen: { ...screen, access: "read" } })).toMatchObject({
    code: "conflict",
    message: /different Runner enrollment request/u,
  });
  // The helper redeeming it becomes the screen of the phone it was minted for.
  const pixelScreen = await redeem(first.token, phoneDescriptor("Pixel screen", false));
  expect(await host.store.getRunnerHomeDeviceId(pixelScreen.runnerId)).toBe(pixel.deviceId);

  // A new phone, whose helper redeemed it before setup heard back: the phone now holds the
  // identity the retry carries, and the retry is still the enrollment it was.
  const fresh = {
    type: "runner.enrollment.createPhone",
    idempotencyKey: randomUUID(),
    name: "Galaxy",
    screen: { target: { kind: "new" }, access: "read", identityHash: identity(7) },
  };
  const minted = await dispatch(fresh);
  if (minted.type !== "runner.enrollment.createPhone") throw new Error("Expected an enrollment");
  const helper = await redeem(minted.token, phoneDescriptor("Galaxy screen", false));
  const galaxy = (await host.store.getRunnerHomeDeviceId(helper.runnerId))!;
  expect(await host.store.getDevice(galaxy)).toMatchObject({ screenIdentityHash: identity(7) });
  expect(await dispatch(fresh)).toEqual(minted);
});

it("reads a stale proof, or one whose app has left its phone, as no proof, and refuses one it cannot check", async () => {
  const pixel = await androidApp("Pixel");
  const galaxy = await androidApp("Galaxy");
  const mint = (name: string, screen: PhoneScreenEnrollment) =>
    dispatch({
      type: "runner.enrollment.createPhone",
      idempotencyKey: randomUUID(),
      name,
      screen,
    });
  const helpers: RunnerId[] = [];
  const redeemed = async (minted: Awaited<ReturnType<typeof mint>>) => {
    if (minted.type !== "runner.enrollment.createPhone") throw new Error("Expected an enrollment");
    const helper = await redeem(minted.token, phoneDescriptor("Phone screen", false));
    helpers.push(helper.runnerId);
    return host.store.getRunnerHomeDeviceId(helper.runnerId);
  };

  // Pixel's app signed it, long ago: no proof, so the person's choice of Galaxy stands rather
  // than being refused as a different phone.
  const stale = await proof(
    pixel.runnerId,
    pixel.privateKey,
    new Date(Date.now() - phoneScreenProofLifetimeMs - 60_000),
  );
  expect(
    await redeemed(
      await mint("Galaxy", {
        target: { kind: "phone", deviceId: galaxy.deviceId },
        access: "read",
        identityHash: identity(8),
        proof: stale,
      }),
    ),
  ).toBe(galaxy.deviceId);
  // Its helper drives Galaxy beside Galaxy's app, so Galaxy is the phone plugged in: the stale
  // proof moves it nowhere, and setting it up as a new phone keeps it there.
  const attach = (target: Record<string, unknown>) => ({
    type: "phone.screen.attach",
    idempotencyKey: randomUUID(),
    runnerId: helpers[0],
    target,
    access: "read",
    identityHash: identity(8),
    proof: stale,
  });
  expect(await refusal(attach({ kind: "phone", deviceId: pixel.deviceId }))).toMatchObject({
    reason: "different-phone",
    message: "The phone plugged in is Galaxy. Plug in Pixel to set up its screen.",
  });
  expect(await dispatch(attach({ kind: "new" }))).toEqual({
    type: "phone.screen.attach",
    deviceId: galaxy.deviceId,
  });
  // With nothing chosen, a stale proof names no phone: the screen is a new one, not Pixel.
  const unnamed = await redeemed(
    await mint("Phone", { target: { kind: "new" }, access: "read", proof: stale }),
  );
  expect(unnamed).not.toBeNull();
  expect([pixel.deviceId, galaxy.deviceId]).not.toContain(unnamed);

  // Pixel's app signed out: its fresh proof names no phone either.
  const pixelProof = await proof(pixel.runnerId, pixel.privateKey);
  await host.store.revokeRunner(pixel.runnerId, host.ownerId);
  const after = await redeemed(
    await mint("Pixel", { target: { kind: "new" }, access: "read", proof: pixelProof }),
  );
  expect([pixel.deviceId, galaxy.deviceId, unnamed]).not.toContain(after);

  // A runner this Home does not know signed nothing it can check: refused, stale or not.
  const stranger = generateKeyPairSync("ed25519");
  for (const issuedAt of [new Date(), new Date(Date.now() - phoneScreenProofLifetimeMs - 60_000)])
    expect(
      await refusal({
        type: "runner.enrollment.createPhone",
        idempotencyKey: randomUUID(),
        name: "Phone",
        screen: {
          target: { kind: "new" },
          access: "read",
          proof: await proof(createId("runner"), stranger.privateKey, issuedAt),
        },
      }),
    ).toMatchObject({ code: "forbidden", message: /which phone it is/u });
});

it("joins an older helper's own phone into the phone its app is, then turns screen control off and on", async () => {
  const pixel = await androidApp("Pixel");
  // Paired before phones were one device: the helper is a phone of its own.
  const helper = await screenHelper();
  const screenOnly = (await host.store.getRunnerHomeDeviceId(helper.runnerId))!;
  expect(screenOnly).not.toBe(pixel.deviceId);

  const attached = await dispatch({
    type: "phone.screen.attach",
    idempotencyKey: randomUUID(),
    runnerId: helper.runnerId,
    target: { kind: "phone", deviceId: pixel.deviceId },
    access: "read",
    identityHash: identity(2),
    proof: await proof(pixel.runnerId, pixel.privateKey),
  });
  expect(attached).toEqual({ type: "phone.screen.attach", deviceId: pixel.deviceId });
  expect(await androidPhones()).toEqual([pixel.deviceId]);
  expect(await drivers(pixel.deviceId)).toEqual([
    { role: "screen", runnerId: helper.runnerId },
    { role: "self", runnerId: pixel.runnerId },
  ]);
  expect(await screenApproval(pixel.deviceId)).toMatchObject({ computerAccess: "read" });

  // "Turn off screen control": the helper goes, the app and the phone stay.
  expect(
    await dispatch({
      type: "phone.screen.detach",
      idempotencyKey: randomUUID(),
      deviceId: pixel.deviceId,
    }),
  ).toEqual({ type: "phone.screen.detach", deviceId: pixel.deviceId });
  expect(await revoked(helper.runnerId)).toBe(true);
  expect(await revoked(pixel.runnerId)).toBe(false);
  expect(await drivers(pixel.deviceId)).toEqual([{ role: "self", runnerId: pixel.runnerId }]);
  expect(await screenApproval(pixel.deviceId)).toBeUndefined();
  expect(await androidPhones()).toEqual([pixel.deviceId]);

  // Set up again by cable, with the phone named.
  const again = await screenHelper({
    target: { kind: "phone", deviceId: pixel.deviceId },
    access: "read-write",
    identityHash: identity(2),
  });
  expect(await host.store.getRunnerHomeDeviceId(again.runnerId)).toBe(pixel.deviceId);
  expect(await screenApproval(pixel.deviceId)).toMatchObject({ computerAccess: "read-write" });

  // A phone that is only its screen is removed, not turned off.
  const alone = await screenHelper({
    target: { kind: "new" },
    access: "read-write",
    identityHash: identity(3),
  });
  const aloneId = DeviceIdSchema.parse((await host.store.getRunnerHomeDeviceId(alone.runnerId))!);
  expect(aloneId).not.toBe(pixel.deviceId);
  expect(
    await refusal({ type: "phone.screen.detach", idempotencyKey: randomUUID(), deviceId: aloneId }),
  ).toMatchObject({ code: "conflict", message: /Remove the phone instead/u });
});

it("removes a phone with its app and its screen helper, and keeps it when only the app signs out", async () => {
  const pixel = await androidApp("Pixel");
  const helper = await screenHelper({
    target: { kind: "phone", deviceId: pixel.deviceId },
    access: "read-write",
    identityHash: identity(4),
    proof: await proof(pixel.runnerId, pixel.privateKey),
  });
  // The app signs out: the phone stays, as a phone with its screen.
  const signedOut = await host.store.revokeRunner(pixel.runnerId, host.ownerId);
  expect(signedOut).toMatchObject({ removedDeviceIds: [], keptDeviceIds: [pixel.deviceId] });
  expect(await androidPhones()).toEqual([pixel.deviceId]);
  expect(await screenApproval(pixel.deviceId)).toMatchObject({ status: "connected" });

  const galaxy = await androidApp("Galaxy");
  const galaxyHelper = await screenHelper({
    target: { kind: "phone", deviceId: galaxy.deviceId },
    access: "read-write",
    identityHash: identity(5),
    proof: await proof(galaxy.runnerId, galaxy.privateKey),
  });
  await dispatch({
    type: "machine.revoke",
    idempotencyKey: randomUUID(),
    machineId: galaxy.deviceId,
  });
  expect(await revoked(galaxy.runnerId)).toBe(true);
  expect(await revoked(galaxyHelper.runnerId)).toBe(true);
  expect(await androidPhones()).toEqual([pixel.deviceId]);
  expect(await screenApproval(galaxy.deviceId)).toBeUndefined();
  // The other phone's helper is untouched.
  expect(await revoked(helper.runnerId)).toBe(false);
});
