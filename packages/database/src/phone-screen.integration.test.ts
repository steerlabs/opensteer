import { createId, DeviceIdSchema, type DeviceId, type RunnerId } from "@opensteer/core";
import { integrationDefinitionDigest } from "@opensteer/integration-core/digest";
import { machineAccessPolicyDefault, type RunnerDescriptor } from "@opensteer/protocol";
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createDatabase } from "./connection.js";
import { prepareDeviceDefinition } from "./device-access-compiler.js";
import { computerDefinitions } from "./device-access-lock.js";
import { IntegrationPlatformStore } from "./integration-platform-store.js";
import { seedPrivatePublisher } from "./private-publisher.test-support.js";
import { testRunnerDescriptor } from "./runner-fixture.test-support.js";
import type { RunnerEnrollmentScreenSetup } from "./schema.js";
import { jsonValue } from "./store-primitives.js";
import { OpensteerStore } from "./store.js";
import { cloneTestDatabase, type TestDatabase } from "./test-database.test-support.js";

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
      routeOrigin: "https://phone.invalid",
    })
    .onConflict((c) =>
      c
        .column("singletonKey")
        .doUpdateSet({ mode: "private", routeOrigin: "https://phone.invalid" }),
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

const hash = (n: number) => String(n).repeat(64).slice(0, 64);

async function enroll(input: {
  readonly name: string;
  readonly descriptor: (runnerId: RunnerId) => RunnerDescriptor;
  readonly deviceProfile?: "iphone" | "android-screen";
  readonly screenSetup?: RunnerEnrollmentScreenSetup;
  readonly allowedModules?: readonly ("browser" | "integrations")[];
}) {
  const runnerId = createId("runner");
  const token = randomUUID();
  await store.createRunnerEnrollment({
    allowedModules: input.allowedModules ?? ["browser", "integrations"],
    createdBy: fixture.userId,
    ...(input.deviceProfile ? { deviceProfile: input.deviceProfile } : {}),
    ...(input.screenSetup ? { screenSetup: input.screenSetup } : {}),
    expiresAt: new Date(Date.now() + 60000),
    id: `ren_${token}`,
    idempotencyKey: token,
    name: input.name,
    requestFingerprint: token,
    runnerKind: "local",
    tokenHash: token,
  });
  const descriptor = input.descriptor(runnerId);
  await store.enrollRunnerConnection({
    descriptor,
    enrollmentTokenHash: token,
    publicKeyPem: `test-key-${token}`,
    publicKeyFingerprint: `test-fingerprint-${token}`,
  });
  return { runnerId, descriptor };
}
const helperDescriptor = (runnerId: RunnerId, name = "Opensteer Screen Control") => ({
  ...testRunnerDescriptor({
    runnerId,
    runnerKind: "local",
    name,
    environmentId: createId("environment"),
    modules: { integrations: { platform: "android", protocolVersion: 4 } },
  }),
  capabilities: [],
  device: { form: "phone" as const, platform: "android" as const },
});
/** The Opensteer app on an Android phone: the phone's own row. */
async function androidApp(name = "Pixel") {
  const { runnerId } = await enroll({
    name,
    descriptor: (id) => ({
      ...testRunnerDescriptor({
        runnerId: id,
        runnerKind: "local",
        name,
        environmentId: createId("environment"),
        modules: { integrations: { platform: "android", protocolVersion: 4 } },
      }),
      capabilities: [],
      device: { form: "phone", platform: "android", app: "opensteer" },
    }),
  });
  return { runnerId, deviceId: await store.requireSelfDeviceId(runnerId) };
}
/** A Mac whose Opensteer drives iPhone screens. */
async function screenMac(name = "Mac") {
  const token = randomUUID();
  const runnerId = createId("runner");
  await store.createRunnerEnrollment({
    allowedModules: ["browser", "integrations"],
    createdBy: fixture.userId,
    expiresAt: new Date(Date.now() + 60000),
    id: token,
    idempotencyKey: token,
    name,
    requestFingerprint: token,
    runnerKind: "local",
    tokenHash: token,
  });
  const connection = await store.enrollRunnerConnection({
    descriptor: {
      ...testRunnerDescriptor({
        runnerId,
        runnerKind: "local",
        name,
        environmentId: createId("environment"),
        modules: { integrations: { platform: "darwin", screenDrivers: 1 } },
      }),
      device: { platform: "macos", form: "desktop", app: "opensteer" },
    },
    enrollmentTokenHash: token,
    publicKeyPem: `test-key-${token}`,
    publicKeyFingerprint: `test-fingerprint-${token}`,
  });
  return { runnerId, connectionGeneration: connection.connectionGeneration };
}
/** The Opensteer app on an iPhone: the iPhone's own row. */
async function iphoneApp() {
  const { runnerId } = await enroll({
    name: "iPhone",
    deviceProfile: "iphone",
    descriptor: (id) => ({
      ...testRunnerDescriptor({
        runnerId: id,
        runnerKind: "local",
        name: "iPhone",
        environmentId: createId("environment"),
        modules: { integrations: { platform: "ios", protocolVersion: 2 } },
      }),
      capabilities: [],
      device: { platform: "ios", form: "phone" },
    }),
  });
  return { runnerId, deviceId: await store.requireSelfDeviceId(runnerId) };
}
/** A Mac that drives the iPhone's screen, turning it on at `access` when given. */
function attachMac(
  mac: Awaited<ReturnType<typeof screenMac>>,
  phoneId: DeviceId,
  options: { readonly access?: "read" | "read-write"; readonly widens?: () => Promise<void> } = {},
) {
  return store.attachIphoneScreen({
    ...actor(),
    driverRunnerId: mac.runnerId,
    driverConnectionGeneration: mac.connectionGeneration,
    negotiatedScreenDrivers: 1,
    identityHash: hash(7),
    ...(options.access ? { screen: { access: options.access }, widens: options.widens } : {}),
    target: { kind: "phone", deviceId: phoneId },
  });
}
/** Opensteer Screen Control redeeming a screen enrollment (or an older client's, without one). */
async function screenHelper(setup?: RunnerEnrollmentScreenSetup, name = "Pixel screen") {
  return (
    await enroll({
      name,
      descriptor: (id) => helperDescriptor(id),
      ...(setup ? { deviceProfile: "android-screen" as const, screenSetup: setup } : {}),
    })
  ).runnerId;
}
const drivers = async (deviceId: DeviceId) =>
  (await store.listDeviceDrivers({ deviceId })).map(({ role, runnerId }) => ({ role, runnerId }));
const screenApproval = (deviceId: DeviceId) =>
  db
    .selectFrom("integrationConnections")
    .select(["id", "runnerId", "deviceId", "computerAccess", "computerRule", "status"])
    .where("integrationDefinitionId", "=", "android-phone")
    .where("deviceId", "=", deviceId)
    .where("status", "!=", "revoked")
    .executeTakeFirst();
const device = async (deviceId: DeviceId) => (await store.getDevice(deviceId))!;
const revoked = async (runnerId: RunnerId) =>
  (
    await db
      .selectFrom("runners")
      .select("revokedAt")
      .where("id", "=", runnerId)
      .executeTakeFirstOrThrow()
  ).revokedAt !== null;
/** A Home installs its built-in apps as it needs them; these tests approve one directly. */
async function installAndroidScreen() {
  const definition = computerDefinitions.find(({ id }) => id === "android-phone")!;
  await new IntegrationPlatformStore(db).install({
    ...prepareDeviceDefinition({ definition }),
    actorUserId: fixture.userId,
    requestId: randomUUID(),
  });
  return definition;
}
const actor = () => ({ sessionId, userId: fixture.userId, idempotencyKey: randomUUID() });
async function agentGrant(resources: readonly unknown[]) {
  const id = `con_${randomUUID()}`;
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
      id,
      label: "Screen agent",
      lastUsedAt: null,
      resource: "https://example.test/mcp",
      revokedAt: null,
      connectedAt: new Date(),
      userId: fixture.userId,
    })
    .execute();
  return async () =>
    (
      await db
        .selectFrom("agentConnections")
        .select("grant")
        .where("id", "=", id)
        .executeTakeFirstOrThrow()
    ).grant;
}

it("sets up a new phone's screen in one step: one row, its screen on, no device of the helper's own", async () => {
  const helper = await screenHelper({
    deviceId: null,
    access: "read-write",
    identityHash: hash(1),
  });
  expect(await store.getSelfDeviceId(helper)).toBeNull();
  const phoneId = (await store.getRunnerHomeDeviceId(helper))!;
  expect(await device(phoneId)).toMatchObject({
    kind: "phone",
    platform: "android",
    form: "phone",
    name: "Pixel screen",
    screenIdentityHash: hash(1),
    accessPolicy: { use: true, apps: true, browser: false, reach: "nobody", commands: false },
  });
  expect(await drivers(phoneId)).toEqual([{ role: "screen", runnerId: helper }]);
  expect(await screenApproval(phoneId)).toMatchObject({
    runnerId: null,
    computerAccess: "read-write",
    computerRule: "allow",
    status: "connected",
  });
  expect(
    await db
      .selectFrom("runners")
      .select("deviceProfile")
      .where("id", "=", helper)
      .executeTakeFirstOrThrow(),
  ).toEqual({ deviceProfile: "android-screen" });
  // The person hears that it joined, as with any phone.
  expect(await store.listDeviceConnectedNotices(fixture.userId)).toEqual([
    expect.objectContaining({ deviceId: phoneId, name: "Pixel screen" }),
  ]);
  // Its later handshakes never make it a device of its own, nor undo the name the person gave
  // the phone.
  await store.renameDevice(phoneId, fixture.userId, "Work phone");
  await store.authenticateRunnerConnection(helperDescriptor(helper, "Screen Control"));
  expect(await store.getSelfDeviceId(helper)).toBeNull();
  expect(await drivers(phoneId)).toEqual([{ role: "screen", runnerId: helper }]);
  expect((await device(phoneId)).name).toBe("Work phone");
});

it("adds the screen to the phone its app is: one row with two drivers, screen allowed", async () => {
  const app = await androidApp();
  const helper = await screenHelper({
    deviceId: app.deviceId,
    access: "read",
    identityHash: hash(2),
  });
  expect(await store.getRunnerHomeDeviceId(helper)).toBe(app.deviceId);
  expect(await drivers(app.deviceId)).toEqual([
    { role: "screen", runnerId: helper },
    { role: "self", runnerId: app.runnerId },
  ]);
  expect(await device(app.deviceId)).toMatchObject({
    screenIdentityHash: hash(2),
    accessPolicy: { use: true, apps: true },
  });
  expect(await screenApproval(app.deviceId)).toMatchObject({
    computerAccess: "read",
    computerRule: "allow",
    status: "connected",
    runnerId: null,
  });
  // Older clients name the phone by its app's Runner, and its helper by the phone.
  expect(await store.getDeviceLegacyRunnerId(app.deviceId)).toBe(app.runnerId);
  const listed = await store.listDevices({
    ownerId: fixture.userId,
    includeDeployment: true,
    limit: 100,
  });
  expect(listed.devices.filter(({ kind }) => kind === "phone").map(({ id }) => id)).toEqual([
    app.deviceId,
  ]);
});

it("resolves the plugged-in phone from the app's proof or its identity, and refuses another phone", async () => {
  const pixel = await androidApp("Pixel");
  const galaxy = await androidApp("Galaxy");
  await db
    .updateTable("devices")
    .set({ screenIdentityHash: hash(3) })
    .where("id", "=", galaxy.deviceId)
    .execute();
  const resolve = (input: Partial<Parameters<OpensteerStore["resolveAndroidScreenPhone"]>[0]>) =>
    store.resolveAndroidScreenPhone({ ownerId: fixture.userId, target: { kind: "new" }, ...input });
  // Nothing names the plugged-in phone: a new one, never guessed onto the person's phones.
  await expect(resolve({})).resolves.toBeNull();
  await expect(resolve({ identityHash: hash(9) })).resolves.toBeNull();
  // The app proved which phone it is.
  await expect(resolve({ proofDeviceId: pixel.deviceId })).resolves.toBe(pixel.deviceId);
  await expect(
    resolve({ target: { kind: "phone", deviceId: pixel.deviceId }, proofDeviceId: pixel.deviceId }),
  ).resolves.toBe(pixel.deviceId);
  await expect(
    resolve({
      target: { kind: "phone", deviceId: galaxy.deviceId },
      proofDeviceId: pixel.deviceId,
    }),
  ).rejects.toMatchObject({
    code: "conflict",
    reason: "different-phone",
    message: "The phone plugged in is Pixel. Plug in Galaxy to set up its screen.",
  });
  // A phone that already holds this screen's identity is that phone.
  await expect(resolve({ identityHash: hash(3) })).resolves.toBe(galaxy.deviceId);
  await expect(
    resolve({ target: { kind: "phone", deviceId: pixel.deviceId }, identityHash: hash(3) }),
  ).rejects.toMatchObject({ reason: "different-phone", message: /plugged in is Galaxy/u });
  // A phone that holds another phone's identity is not this one.
  await expect(
    resolve({ target: { kind: "phone", deviceId: galaxy.deviceId }, identityHash: hash(4) }),
  ).rejects.toMatchObject({ reason: "different-phone", message: /Plug in Galaxy/u });
  // Only the person's own app names a phone; any Runner this Home knows has a key to check.
  const key = expect.stringContaining("test-key");
  expect(
    await store.phoneScreenProofSigner({ runnerId: pixel.runnerId, ownerId: fixture.userId }),
  ).toEqual({ deviceId: pixel.deviceId, publicKeyPem: key });
  expect(
    await store.phoneScreenProofSigner({ runnerId: pixel.runnerId, ownerId: createId("user") }),
  ).toEqual({ deviceId: null, publicKeyPem: key });
  const helper = await screenHelper({
    deviceId: pixel.deviceId,
    access: null,
    identityHash: hash(5),
  });
  expect(await store.phoneScreenProofSigner({ runnerId: helper, ownerId: fixture.userId })).toEqual(
    { deviceId: null, publicKeyPem: key },
  );
  expect(
    await store.phoneScreenProofSigner({ runnerId: createId("runner"), ownerId: fixture.userId }),
  ).toBeNull();
  // A proof naming a phone that is not one of the person's is no proof.
  await expect(
    resolve({ proofDeviceId: DeviceIdSchema.parse(createId("device")) }),
  ).resolves.toBeNull();
  // Set up with no access chosen yet: "Let agents use" and apps are on, the screen is not.
  expect(await screenApproval(pixel.deviceId)).toBeUndefined();
  expect(await device(pixel.deviceId)).toMatchObject({ accessPolicy: { use: true, apps: true } });
});

it("signs out the helper a new one replaces, and keeps the phone and its screen approval", async () => {
  const app = await androidApp();
  const first = await screenHelper({
    deviceId: app.deviceId,
    access: "read-write",
    identityHash: hash(1),
  });
  const approval = (await screenApproval(app.deviceId))!;
  const second = await screenHelper({
    deviceId: app.deviceId,
    access: "read-write",
    identityHash: hash(1),
  });
  expect(await revoked(first)).toBe(true);
  expect(await revoked(second)).toBe(false);
  expect(await drivers(app.deviceId)).toEqual([
    { role: "screen", runnerId: second },
    { role: "self", runnerId: app.runnerId },
  ]);
  expect(await screenApproval(app.deviceId)).toEqual(approval);
  expect((await device(app.deviceId)).removedAt).toBeNull();
  // A redemption for a phone that changed since is refused, nothing written.
  await expect(
    screenHelper({ deviceId: app.deviceId, access: "read", identityHash: hash(2) }),
  ).rejects.toMatchObject({ reason: "different-phone" });
  expect(await drivers(app.deviceId)).toEqual([
    { role: "screen", runnerId: second },
    { role: "self", runnerId: app.runnerId },
  ]);
});

it("makes an older client's helper a screen-only phone, whose access is set afterwards by its Runner", async () => {
  const helper = await screenHelper();
  expect(
    await db
      .selectFrom("runners")
      .select("deviceProfile")
      .where("id", "=", helper)
      .executeTakeFirstOrThrow(),
  ).toEqual({ deviceProfile: "android-screen" });
  expect(await store.getSelfDeviceId(helper)).toBeNull();
  const phoneId = (await store.getRunnerHomeDeviceId(helper))!;
  expect(await device(phoneId)).toMatchObject({
    kind: "phone",
    platform: "android",
    accessPolicy: { use: false, browser: false, reach: "nobody" },
  });
  expect(await screenApproval(phoneId)).toBeUndefined();
  // Turned on as it always was, by the helper's Runner: the approval and the phone's apps together.
  await store.updateDeviceAccessPolicy({
    deviceId: phoneId,
    ownerId: fixture.userId,
    allowDeployment: false,
    expectedRevision: (await device(phoneId)).accessPolicyRevision,
    policy: { ...machineAccessPolicyDefault, use: true, browser: false, apps: false },
  });
  expect((await device(phoneId)).accessPolicy.apps).toBe(false);
  const definition = await installAndroidScreen();
  const widens = vi.fn(async () => undefined);
  const platform = new IntegrationPlatformStore(db);
  const set = await platform.setComputerConnection({
    runnerId: helper,
    actorUserId: fixture.userId,
    access: "read-write",
    app: null,
    definitionId: "android-phone",
    definitionDigest: integrationDefinitionDigest(definition),
    createIfMissing: true,
    requestId: randomUUID(),
    tools: () => [],
    widens,
  });
  expect(widens).toHaveBeenCalledTimes(1);
  expect(set.connection.computer).toMatchObject({ access: "read-write", runnerId: helper });
  expect((await device(phoneId)).accessPolicy.apps).toBe(true);
  expect(await screenApproval(phoneId)).toMatchObject({ status: "connected", runnerId: null });
  // Lowering it leaves the phone's apps alone.
  await platform.setComputerConnection({
    runnerId: helper,
    actorUserId: fixture.userId,
    access: "read",
    app: null,
    definitionId: "android-phone",
    definitionDigest: integrationDefinitionDigest(definition),
    createIfMissing: true,
    requestId: randomUUID(),
    tools: () => [],
    widens,
  });
  expect(widens).toHaveBeenCalledTimes(1);
  expect((await device(phoneId)).accessPolicy.apps).toBe(true);
  // With the phone's apps turned off, raising its screen turns them back on with it; lowering it
  // leaves them off and asks nothing.
  const appsOff = async () =>
    store.updateDeviceAccessPolicy({
      deviceId: phoneId,
      ownerId: fixture.userId,
      allowDeployment: false,
      expectedRevision: (await device(phoneId)).accessPolicyRevision,
      policy: { ...machineAccessPolicyDefault, use: true, browser: false, apps: false },
    });
  const screenAccess = (access: "read" | "read-write") =>
    platform.setComputerConnection({
      runnerId: helper,
      actorUserId: fixture.userId,
      access,
      app: null,
      definitionId: "android-phone",
      definitionDigest: integrationDefinitionDigest(definition),
      createIfMissing: true,
      requestId: randomUUID(),
      tools: () => [],
      widens,
    });
  await appsOff();
  await screenAccess("read-write");
  expect(widens).toHaveBeenCalledTimes(2);
  expect((await device(phoneId)).accessPolicy.apps).toBe(true);
  await appsOff();
  await screenAccess("read");
  expect(widens).toHaveBeenCalledTimes(2);
  expect((await device(phoneId)).accessPolicy.apps).toBe(false);
  expect(await screenApproval(phoneId)).toMatchObject({ computerAccess: "read", status: "paused" });
  // An older client names this phone by its helper.
  expect(await store.getDeviceLegacyRunnerId(phoneId)).toBe(helper);
  // Removing the phone signs its helper out with it.
  const removed = await store.removeDevice(phoneId, fixture.userId);
  expect(removed.removedDeviceIds).toEqual([phoneId]);
  expect(removed.revokedRunnerIds).toEqual([helper]);
  expect(await revoked(helper)).toBe(true);
});

it("folds a helper's own row into the phone its app is, with its grants and tab, and set up again keeps its access", async () => {
  // A phone set up before phones were one device: the helper's row, and the app's.
  const helper = await screenHelper();
  const screenOnly = (await store.getRunnerHomeDeviceId(helper))!;
  const platform = new IntegrationPlatformStore(db);
  const definition = await installAndroidScreen();
  const approved = await platform.setComputerConnection({
    runnerId: helper,
    actorUserId: fixture.userId,
    access: "read",
    app: null,
    definitionId: "android-phone",
    definitionDigest: integrationDefinitionDigest(definition),
    createIfMissing: true,
    requestId: randomUUID(),
    tools: () => [],
  });
  const screenGrant = {
    kind: "computer-app" as const,
    approvalId: approved.connection.id,
    deviceId: screenOnly,
    app: { kind: "phone-screen" as const, definitionId: "android-phone" },
  };
  const grant = await agentGrant([screenGrant]);
  const tabId = createId("tab");
  await db
    .insertInto("personalTabs")
    .values({
      id: tabId,
      ownerId: fixture.userId,
      kind: "phone",
      computerId: screenOnly,
      title: "Phone",
      openedBy: jsonValue("person"),
    })
    .execute();
  const app = await androidApp();
  const widens = vi.fn(async () => undefined);
  const attach = (access: "read" | "read-write" | null) =>
    store.attachPhoneScreen({
      ...actor(),
      runnerId: helper,
      target: { kind: "phone", deviceId: app.deviceId },
      access,
      identityHash: hash(6),
      proofDeviceId: app.deviceId,
      widens,
    });
  const attached = await attach("read");
  expect(attached).toEqual({
    deviceId: app.deviceId,
    mergedDeviceIds: [screenOnly],
    removal: null,
  });
  expect((await device(screenOnly)).removedAt).not.toBeNull();
  expect(await drivers(app.deviceId)).toEqual([
    { role: "screen", runnerId: helper },
    { role: "self", runnerId: app.runnerId },
  ]);
  expect(await store.getRunnerHomeDeviceId(helper)).toBe(app.deviceId);
  expect(await device(app.deviceId)).toMatchObject({
    screenIdentityHash: hash(6),
    accessPolicy: { use: true, apps: true },
  });
  // Its approval, the agent's grant of it and the person's tab are the phone's now.
  expect(await screenApproval(app.deviceId)).toMatchObject({
    id: approved.connection.id,
    computerAccess: "read",
    status: "connected",
  });
  expect(await grant()).toEqual({
    scope: "selected",
    resources: [{ ...screenGrant, deviceId: app.deviceId }],
  });
  expect(
    (
      await db
        .selectFrom("personalTabs")
        .select("computerId")
        .where("id", "=", tabId)
        .executeTakeFirstOrThrow()
    ).computerId,
  ).toBe(app.deviceId);
  // The app's phone was off, so turning it on asked the person present.
  expect(widens).toHaveBeenCalledTimes(1);
  // Again, with nothing to change: no presence, nothing written.
  const revision = (await device(app.deviceId)).accessPolicyRevision;
  expect(await attach("read")).toEqual({
    deviceId: app.deviceId,
    mergedDeviceIds: [],
    removal: null,
  });
  expect(await attach(null)).toEqual({
    deviceId: app.deviceId,
    mergedDeviceIds: [],
    removal: null,
  });
  expect(widens).toHaveBeenCalledTimes(1);
  expect((await device(app.deviceId)).accessPolicyRevision).toBe(revision);
  // Set up again, the phone keeps what the person chose: a wider access changes nothing and asks
  // nothing, with its agents switched off too. Its access changes where the person chooses it.
  const chosen = await device(app.deviceId);
  await store.updateDeviceAccessPolicy({
    deviceId: app.deviceId,
    ownerId: fixture.userId,
    allowDeployment: false,
    expectedRevision: chosen.accessPolicyRevision,
    policy: { ...chosen.accessPolicy, use: false },
  });
  const switchedOff = (await device(app.deviceId)).accessPolicyRevision;
  const refuse = vi.fn(async () => {
    throw new Error("Confirm it’s you to continue.");
  });
  expect(
    await store.attachPhoneScreen({
      ...actor(),
      runnerId: helper,
      target: { kind: "phone", deviceId: app.deviceId },
      access: "read-write",
      widens: refuse,
    }),
  ).toEqual({ deviceId: app.deviceId, mergedDeviceIds: [], removal: null });
  expect(refuse).not.toHaveBeenCalled();
  expect(await screenApproval(app.deviceId)).toMatchObject({ computerAccess: "read" });
  expect(await device(app.deviceId)).toMatchObject({
    accessPolicyRevision: switchedOff,
    accessPolicy: { use: false },
  });
});

it("keeps a helper that drives a phone beside its app on that phone, unless the app proves another", async () => {
  const pixel = await androidApp("Pixel");
  const galaxy = await androidApp("Galaxy");
  const helper = await screenHelper({ deviceId: pixel.deviceId, access: null, identityHash: null });
  const both = [
    { role: "screen", runnerId: helper },
    { role: "self", runnerId: pixel.runnerId },
  ];
  const phones = await store.phoneDeviceIds(fixture.userId, "android");
  const widens = vi.fn(async () => undefined);
  const attach = (
    target: Parameters<OpensteerStore["attachPhoneScreen"]>[0]["target"],
    proofDeviceId?: DeviceId,
  ) =>
    store.attachPhoneScreen({
      ...actor(),
      runnerId: helper,
      target,
      access: "read",
      ...(proofDeviceId ? { proofDeviceId } : {}),
      widens,
    });
  // Set up again as a new phone: the helper runs on the phone it drives, so that is the phone,
  // and its screen, set up but off, stays off.
  expect(await attach({ kind: "new" })).toEqual({
    deviceId: pixel.deviceId,
    mergedDeviceIds: [],
    removal: null,
  });
  expect(await drivers(pixel.deviceId)).toEqual(both);
  expect(await store.phoneDeviceIds(fixture.userId, "android")).toEqual(phones);
  expect(await screenApproval(pixel.deviceId)).toBeUndefined();
  expect(widens).not.toHaveBeenCalled();
  // Another phone, with nothing proving it is the one plugged in: refused, nothing moves.
  await expect(attach({ kind: "phone", deviceId: galaxy.deviceId })).rejects.toMatchObject({
    code: "conflict",
    reason: "different-phone",
    message: "The phone plugged in is Pixel. Plug in Galaxy to set up its screen.",
  });
  expect(await drivers(pixel.deviceId)).toEqual(both);
  expect(await drivers(galaxy.deviceId)).toEqual([{ role: "self", runnerId: galaxy.runnerId }]);
  // The app on the plugged-in phone proving it is Galaxy moves the screen there.
  expect(await attach({ kind: "phone", deviceId: galaxy.deviceId }, galaxy.deviceId)).toEqual({
    deviceId: galaxy.deviceId,
    mergedDeviceIds: [],
    removal: null,
  });
  expect(await drivers(galaxy.deviceId)).toEqual([
    { role: "screen", runnerId: helper },
    { role: "self", runnerId: galaxy.runnerId },
  ]);
  expect(await drivers(pixel.deviceId)).toEqual([{ role: "self", runnerId: pixel.runnerId }]);
  // Galaxy had no screen, so setting it up turned it on.
  expect(await screenApproval(galaxy.deviceId)).toMatchObject({ computerAccess: "read" });
  expect(widens).toHaveBeenCalledTimes(1);
});

it("turns screen control off on a phone whose app stays, and refuses it on a phone that is only its screen", async () => {
  const app = await androidApp();
  const helper = await screenHelper({
    deviceId: app.deviceId,
    access: "read-write",
    identityHash: hash(1),
  });
  const grant = await agentGrant([{ kind: "device", deviceId: app.deviceId }]);
  const off = await store.detachPhoneScreen({ ...actor(), deviceId: app.deviceId });
  expect(off.removal).toMatchObject({
    revokedRunnerIds: [helper],
    removedDeviceIds: [],
    detachedDeviceBindings: [expect.objectContaining({ deviceId: app.deviceId, role: "screen" })],
  });
  expect(off.removal?.revokedComputerConnectionIds).toHaveLength(1);
  expect(await revoked(helper)).toBe(true);
  expect(await revoked(app.runnerId)).toBe(false);
  expect(await drivers(app.deviceId)).toEqual([{ role: "self", runnerId: app.runnerId }]);
  expect(await screenApproval(app.deviceId)).toBeUndefined();
  expect(await device(app.deviceId)).toMatchObject({
    removedAt: null,
    accessPolicy: { use: true, apps: true },
  });
  expect(await grant()).toEqual({
    scope: "selected",
    resources: [{ kind: "device", deviceId: app.deviceId }],
  });
  const screenOnly = await screenHelper({
    deviceId: null,
    access: "read-write",
    identityHash: hash(2),
  });
  await expect(
    store.detachPhoneScreen({
      ...actor(),
      deviceId: (await store.getRunnerHomeDeviceId(screenOnly))!,
    }),
  ).rejects.toMatchObject({ code: "conflict", message: /Remove the phone instead/u });
});

it("removing a phone signs out its app and its screen helper together", async () => {
  const app = await androidApp();
  const helper = await screenHelper({
    deviceId: app.deviceId,
    access: "read-write",
    identityHash: hash(1),
  });
  const approval = (await screenApproval(app.deviceId))!;
  const removed = await store.removeDevice(app.deviceId, fixture.userId);
  expect(removed.removedDeviceIds).toEqual([app.deviceId]);
  expect([...removed.revokedRunnerIds].sort()).toEqual([app.runnerId, helper].sort());
  expect(removed.revokedComputerConnectionIds).toContain(approval.id);
  expect(await revoked(app.runnerId)).toBe(true);
  expect(await revoked(helper)).toBe(true);
  expect(await store.listDeviceDrivers({ deviceId: app.deviceId })).toEqual([]);
  expect((await device(app.deviceId)).removedAt).not.toBeNull();
});

it("signing the app out keeps a phone that still has its screen, with its approval and grants", async () => {
  const app = await androidApp();
  const helper = await screenHelper({
    deviceId: app.deviceId,
    access: "read-write",
    identityHash: hash(1),
  });
  const approval = (await screenApproval(app.deviceId))!;
  const grant = await agentGrant([
    { kind: "device", deviceId: app.deviceId },
    {
      kind: "computer-app",
      approvalId: approval.id,
      deviceId: app.deviceId,
      app: { kind: "phone-screen", definitionId: "android-phone" },
    },
  ]);
  const before = await grant();
  const signedOut = await store.revokeRunner(app.runnerId, fixture.userId);
  expect(signedOut).toMatchObject({
    removedDeviceIds: [],
    keptDeviceIds: [app.deviceId],
    revokedRunnerIds: [app.runnerId],
    detachedDeviceBindings: [expect.objectContaining({ deviceId: app.deviceId, role: "self" })],
  });
  expect(await revoked(helper)).toBe(false);
  expect((await device(app.deviceId)).removedAt).toBeNull();
  expect(await drivers(app.deviceId)).toEqual([{ role: "screen", runnerId: helper }]);
  expect(await screenApproval(app.deviceId)).toEqual(approval);
  expect(await grant()).toEqual(before);
  // A phone without its app holds what it can: use, its apps and its screen.
  expect(await device(app.deviceId)).toMatchObject({
    accessPolicy: {
      use: true,
      apps: true,
      browser: false,
      agents: false,
      reach: "nobody",
      commands: false,
      forwarding: false,
      shares: [],
    },
  });
  await expect(
    store.updateDeviceAccessPolicy({
      deviceId: app.deviceId,
      ownerId: fixture.userId,
      allowDeployment: false,
      expectedRevision: (await device(app.deviceId)).accessPolicyRevision,
      policy: { ...machineAccessPolicyDefault, use: false, browser: false, apps: true },
    }),
  ).resolves.toMatchObject({ outcome: "updated" });
  // Its helper still speaks for it; signing out again changes nothing.
  expect(await store.getRunnerHomeDeviceId(helper)).toBe(app.deviceId);
  expect(await store.revokeRunner(app.runnerId, fixture.userId)).toMatchObject({
    removedDeviceIds: [],
    keptDeviceIds: [app.deviceId],
  });
  // A helper signed out by itself takes a phone that is only its screen with it.
  const alone = await store.revokeRunner(helper, fixture.userId);
  expect(alone.removedDeviceIds).toEqual([app.deviceId]);
  expect((await device(app.deviceId)).removedAt).not.toBeNull();
});

it("signing out an app-only phone still removes it", async () => {
  const app = await androidApp();
  const signedOut = await store.revokeRunner(app.runnerId, fixture.userId);
  expect(signedOut).toMatchObject({ removedDeviceIds: [app.deviceId], keptDeviceIds: [] });
  expect((await device(app.deviceId)).removedAt).not.toBeNull();
});

it("signing the iPhone app out keeps the iPhone its Mac drives", async () => {
  const macDriver = await screenMac();
  const mac = macDriver.runnerId;
  const { runnerId: iphone, deviceId: phoneId } = await iphoneApp();
  const widens = vi.fn(async () => undefined);
  await attachMac(macDriver, phoneId, { access: "read-write", widens });
  // The screen was turned on with the attach, under one presence.
  expect(widens).toHaveBeenCalledTimes(1);
  const approval = await db
    .selectFrom("integrationConnections")
    .select(["id", "runnerId", "status", "computerAccess"])
    .where("integrationDefinitionId", "=", "iphone-screen")
    .where("deviceId", "=", phoneId)
    .executeTakeFirstOrThrow();
  expect(approval).toMatchObject({
    runnerId: null,
    status: "connected",
    computerAccess: "read-write",
  });
  expect(await device(phoneId)).toMatchObject({ accessPolicy: { use: true, apps: true } });
  const signedOut = await store.revokeRunner(iphone, fixture.userId);
  expect(signedOut).toMatchObject({ removedDeviceIds: [], keptDeviceIds: [phoneId] });
  expect(await drivers(phoneId)).toEqual([{ role: "screen", runnerId: mac }]);
  expect(
    await db
      .selectFrom("integrationConnections")
      .select(["id", "runnerId", "status", "computerAccess"])
      .where("id", "=", approval.id)
      .executeTakeFirstOrThrow(),
  ).toEqual(approval);
  expect((await device(phoneId)).removedAt).toBeNull();
});

it("turns screen control off on an iPhone whose app stays: each Mac lets go of it, as one detach does", async () => {
  const iphone = await iphoneApp();
  const studio = await screenMac("Studio");
  const laptop = await screenMac("Laptop");
  await attachMac(studio, iphone.deviceId, { access: "read-write", widens: async () => {} });
  await attachMac(laptop, iphone.deviceId);
  const slots = () =>
    db
      .selectFrom("deviceDrivers")
      .select(["runnerId", "generation", "detachedAt"])
      .where("deviceId", "=", iphone.deviceId)
      .where("role", "=", "screen")
      .orderBy("runnerId")
      .execute();
  const before = await slots();
  expect(before.map(({ detachedAt }) => detachedAt)).toEqual([null, null]);
  const grant = await agentGrant([{ kind: "device", deviceId: iphone.deviceId }]);
  const iphoneScreen = () =>
    db
      .selectFrom("integrationConnections")
      .select("id")
      .where("integrationDefinitionId", "=", "iphone-screen")
      .where("deviceId", "=", iphone.deviceId)
      .where("status", "!=", "revoked")
      .executeTakeFirst();
  const approval = (await iphoneScreen())!;

  const request = { ...actor(), deviceId: iphone.deviceId };
  const off = await store.detachPhoneScreen(request);
  expect(off).toEqual({
    deviceId: iphone.deviceId,
    mergedDeviceIds: [],
    removal: expect.objectContaining({
      revokedRunnerIds: [],
      removedDeviceIds: [],
      revokedComputerConnectionIds: [approval.id],
    }),
  });
  expect(await store.detachPhoneScreen(request)).toEqual(off);
  // Each Mac's slot is detached under a generation of its own, past every earlier one; the Macs
  // and the app stay signed in.
  const after = await slots();
  const newest = Math.max(...before.map(({ generation }) => Number(generation)));
  expect(after.every(({ detachedAt }) => detachedAt !== null)).toBe(true);
  expect(new Set(after.map(({ generation }) => generation)).size).toBe(2);
  expect(after.every(({ generation }) => Number(generation) > newest)).toBe(true);
  for (const runnerId of [iphone.runnerId, studio.runnerId, laptop.runnerId])
    expect(await revoked(runnerId)).toBe(false);
  expect(
    await db
      .selectFrom("securityAudit")
      .select("action")
      .where("targetId", "=", iphone.deviceId)
      .where("action", "=", "device.screen.detached")
      .execute(),
  ).toHaveLength(2);
  // As on an Android phone: the iPhone, its apps switch and the agents' grants of it stay; its
  // screen approval goes.
  expect(await drivers(iphone.deviceId)).toEqual([{ role: "self", runnerId: iphone.runnerId }]);
  expect(await iphoneScreen()).toBeUndefined();
  expect(await device(iphone.deviceId)).toMatchObject({
    removedAt: null,
    accessPolicy: { use: true, apps: true },
  });
  expect(await grant()).toEqual({
    scope: "selected",
    resources: [{ kind: "device", deviceId: iphone.deviceId }],
  });
});
