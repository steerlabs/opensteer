import { jsonValue } from "./store-primitives.js";
import { randomUUID } from "node:crypto";
import {
  DeviceIdSchema,
  type AccessDecision,
  type AgentGrant,
  type DeviceReachRule,
} from "@opensteer/core";
import { deviceAccess, type AccessChange, type AccessSetCommand } from "@opensteer/protocol";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createDatabase } from "./connection.js";
import { cloneTestDatabase, type TestDatabase } from "./test-database.test-support.js";
import { seedPersonalFixture } from "./personal-fixture.test-support.js";
import { seedDevice } from "./device-approvals.test-support.js";
import { installPersonalMutationHooks } from "./personal-mutation.js";
import { setAccessRule } from "./access-rule-store.js";
import { IntegrationPlatformStore } from "./integration-platform-store.js";
import { compileDeviceAccess, editedDevicePolicy } from "./device-access-compiler.js";
import { listIntegrationConnections } from "./integration-connections.js";
import { grantedDeviceApprovals } from "./resource-access.js";
import { accessSubject, reachesAccessTarget } from "./access-target.js";
import { OpensteerStore } from "./store.js";

let clone: TestDatabase;
let db: ReturnType<typeof createDatabase>;
const reactions: unknown[] = [];
let fixture: Awaited<ReturnType<typeof seedPersonalFixture>>;
const deviceId = DeviceIdSchema.parse(`dev_${randomUUID()}`);
const app = { bundleId: "com.example.Editor", teamId: null, displayName: "Editor" };
const target = { kind: "app" as const, deviceId, app };
const calendar = {
  kind: "plugin" as const,
  pluginId: "apple-calendar",
  source: { kind: "device" as const, deviceId },
};
beforeEach(async () => {
  clone = await cloneTestDatabase("host");
  db = createDatabase({ connectionString: clone.url });
  fixture = await seedPersonalFixture(db, "/tmp/permission-home");
  await seedDevice(db, { id: deviceId, name: "Studio", ownerUserId: fixture.userId });
  installPersonalMutationHooks(db, {
    wake() {},
    react: (reaction) => void reactions.push(reaction),
    suspend: () => ({ committed() {}, rolledBack() {} }),
    onFailure(error) {
      throw error;
    },
  });
});
afterEach(async () => {
  await db.destroy();
  await clone.drop();
});
function save(
  change: AccessChange,
  options: { key?: string; expectedRevision?: string; widens?: () => Promise<void> } = {},
) {
  const idempotencyKey = options.key ?? randomUUID();
  const command: AccessSetCommand = {
    type: "access.set",
    change,
    idempotencyKey,
    expectedRevision: options.expectedRevision,
  };
  return setAccessRule(db, command, {
    ownerUserId: fixture.userId,
    identity: {
      type: command.type,
      idempotencyKey,
      requestedBy: fixture.userId,
      authoritySource: { kind: "person" },
      request: { change },
    },
    widens: options.widens,
  });
}
const rows = () =>
  db.selectFrom("integrationConnections").selectAll().where("deviceId", "=", deviceId).execute();
async function reportCalendar() {
  await db
    .updateTable("integrationConnections")
    .set({
      builtinOperations: jsonValue([
        {
          name: "list_events",
          effect: "read",
          title: "List events",
          description: "Lists calendar events",
          inputSchema: { type: "object" },
          outputSchema: null,
        },
      ]),
    })
    .where("deviceId", "=", deviceId)
    .where("integrationDefinitionId", "=", calendar.pluginId)
    .execute();
}
const policy = () =>
  db
    .selectFrom("devices")
    .select(["accessPolicy", "accessPolicyRevision"])
    .where("id", "=", deviceId)
    .executeTakeFirstOrThrow();
it("compiles every combination into the stored policy, connection, personal grant and callable tools", async () => {
  const store = new IntegrationPlatformStore(db);
  await save({ ...target, rule: "allow" });
  await reportCalendar();
  const modes: (DeviceReachRule | undefined)[] = [undefined, "allow", "selected", "ask", "refuse"];
  const choices: (AccessDecision | null)[] = [null, "allow", "ask", "refuse"];
  for (const preset of ["allow", "ask"] as const)
    for (const apps of modes)
      for (const files of modes)
        for (const off of [true, false])
          for (const rule of choices) {
            const kept = { browser: true, runTasks: true, forwarding: true };
            const result = await db.transaction().execute((tx) =>
              compileDeviceAccess(tx, deviceId, {
                policy: {
                  use: !off,
                  reach: "nobody",
                  commands: false,
                  forwarding: false,
                  shares: [],
                  rules: { preset, apps, files, kept },
                },
                edits: [
                  { app, definitionId: "macos-app", rule, names: null, access: "read-write" },
                ],
              }),
            );
            const filesOn = !off && (files ?? preset) === "allow";
            const appsOn = !off && apps !== "refuse";
            const allowed = appsOn && (rule ?? apps ?? preset) === "allow";
            expect(deviceAccess(result.policy)).toMatchObject({
              agents: filesOn,
              files: filesOn || (!off && files === "selected"),
              apps: appsOn,
              commands: filesOn,
            });
            expect(result.policy.forwarding && !off).toBe(filesOn);
            const connections = await rows();
            const tools = await store.listCallableTools({
              kind: "person",
              ownerUserId: fixture.userId,
            });
            const grants = await db
              .selectFrom("integrationGrants")
              .selectAll()
              .where("ownerUserId", "=", fixture.userId)
              .execute();
            for (const c of connections) {
              const on = c.computerApp ? allowed : !off && preset === "allow";
              expect(c.status).toBe(on ? "connected" : "paused");
              expect(grants.find((g) => g.connectionId === c.id)?.status).toBe(
                on ? "active" : "paused",
              );
              const reported =
                c.computerApp !== null || c.integrationDefinitionId === calendar.pluginId;
              expect(tools.some((t) => t.grant.connectionId === c.id)).toBe(on && reported);
            }
          }
}, 120000);
it("lets an agent be given Calendar before approval without lending it any tools", async () => {
  const owner = fixture.userId;
  await save({ kind: "device", deviceId, access: "ask" });
  const sources = await rows();
  const source = sources.find((row) => row.integrationDefinitionId === calendar.pluginId)!;
  const grant: AgentGrant = {
    scope: "selected",
    tasks: false,
    resources: [
      {
        kind: "plugin",
        target: { kind: "device-account", integrationConnectionId: source.id },
        access: "read",
      },
    ],
  };
  expect(source.status).toBe("paused");
  expect(reachesAccessTarget(grant, calendar, sources)).toBe(true);
  expect(reachesAccessTarget(grant, { ...calendar, pluginId: "apple-contacts" }, sources)).toBe(
    false,
  );
  expect(await listIntegrationConnections(db, owner, [deviceId])).toEqual([]);
  expect(await grantedDeviceApprovals(db, owner, grant)).toEqual([]);
  await save({ ...calendar, rule: "allow" });
  expect(await listIntegrationConnections(db, owner, [deviceId])).toMatchObject([
    { id: source.id },
  ]);
  expect(await grantedDeviceApprovals(db, owner, grant)).toHaveLength(1);
  await save({ ...calendar, rule: "refuse" });
  expect(await grantedDeviceApprovals(db, owner, grant)).toEqual([]);
  expect(reachesAccessTarget(grant, calendar, await rows())).toBe(true);
});

it("keeps a selection and alias through disconnect, re-allow, replay and stale revisions", async () => {
  const store = new IntegrationPlatformStore(db);
  await save({ kind: "device", deviceId, access: "allow" });
  await save({ ...target, rule: null });
  const c = (await rows()).find((r) => r.computerApp)!;
  const ownerUserId = fixture.userId;
  const grant: AgentGrant = {
    scope: "selected",
    tasks: false,
    resources: [
      {
        kind: "computer-app",
        deviceId,
        approvalId: c.id,
        app: { kind: "mac-app", bundleId: "com.example.editor", teamId: null },
      },
    ],
  };
  const personal = () =>
    db
      .selectFrom("integrationGrants")
      .selectAll()
      .where("connectionId", "=", c.id)
      .executeTakeFirstOrThrow();
  const held = await personal();
  await store.revokeComputerConnection({
    connectionId: c.id,
    ownerUserId,
    requestId: randomUUID(),
  });
  expect((await rows()).find((r) => r.id === c.id)).toMatchObject({
    computerRule: "refuse",
    status: "paused",
  });
  expect(await grantedDeviceApprovals(db, ownerUserId, grant)).toHaveLength(0);
  expect(reachesAccessTarget(grant, target, await rows())).toBe(true);
  expect(reachesAccessTarget(grant, calendar, await rows())).toBe(false);
  const options = { key: randomUUID(), widens: vi.fn(async () => {}) };
  const first = await save({ ...target, rule: null }, options);
  expect(options.widens).toHaveBeenCalledOnce();
  expect(await save({ ...target, rule: null }, options)).toEqual({
    result: first.result,
    effects: null,
    plugin: null,
  });
  expect(options.widens).toHaveBeenCalledOnce();
  expect(
    (await save({ ...target, rule: "refuse" }, { expectedRevision: "1" })).result.outcome,
  ).toBe("conflict");
  expect(await personal()).toMatchObject({ id: held.id, alias: held.alias, status: "active" });
  expect(await grantedDeviceApprovals(db, ownerUserId, grant)).toHaveLength(1);
});
it("keeps a selected tool list with Apps off and compares hidden authority while the device is off", async () => {
  const store = new IntegrationPlatformStore(db);
  await save({ kind: "apps", deviceId, rule: "refuse" });
  await save({ ...calendar, rule: "allow", tools: { kind: "selected", names: ["list_events"] } });
  const callable = () => store.listCallableTools({ kind: "person", ownerUserId: fixture.userId });
  expect(await callable()).toEqual([]);
  await reportCalendar();
  expect(await callable()).toHaveLength(1);
  await save({ kind: "device", deviceId, access: "none" });
  expect(await callable()).toEqual([]);
  const widens = vi.fn(async () => {
    throw new Error("Confirm");
  });
  await expect(save({ ...calendar, tools: { kind: "all" } }, { widens })).rejects.toThrow(
    "Confirm",
  );
  await save({ kind: "device", deviceId, access: "ask" });
  expect(await callable()).toHaveLength(1);
});
it("preserves the old form's invisible choices and never opens a main computer's closed SSH door", async () => {
  const store = new OpensteerStore(db);
  const home = DeviceIdSchema.parse(fixture.runnerId);
  await store.updateDeviceAccessPolicy({
    deviceId: home,
    ownerId: fixture.userId,
    expectedRevision: (
      await db
        .selectFrom("devices")
        .select("accessPolicyRevision")
        .where("id", "=", home)
        .executeTakeFirstOrThrow()
    ).accessPolicyRevision,
    allowDeployment: true,
    policy: { reach: "nobody", commands: false, forwarding: false, shares: [] },
  });
  await save({ kind: "device", deviceId: home, access: "allow" });
  const d = await store.getDevice(home);
  expect(d?.accessPolicy).toMatchObject({
    use: true,
    agents: true,
    reach: "nobody",
    commands: false,
  });
  expect(d?.accessPolicy).not.toHaveProperty("rules");
  // Asking for it could only end in a card nobody can save.
  expect(
    (await accessSubject(db, fixture.userId, { kind: "files", deviceId: home }))?.rule.decision,
  ).toBe("refuse");
  await expect(save({ kind: "device", deviceId: home, access: "none" })).rejects.toMatchObject({
    code: "bad_request",
  });
  await save({ kind: "apps", deviceId, rule: "selected" });
  const old = (await store.getDevice(deviceId))!.accessPolicy;
  await store.updateDeviceAccessPolicy({
    deviceId,
    ownerId: fixture.userId,
    expectedRevision: (await policy()).accessPolicyRevision,
    allowDeployment: true,
    policy: { ...old, browser: false },
  });
  expect((await policy()).accessPolicy.rules?.apps).toBe("selected");
});

it.each([
  {
    platform: "windows",
    identity: {
      platform: "windows",
      kind: "desktop",
      appUserModelId: null,
      packageFamily: null,
      executableIdentity: "editor.exe",
      publisherIdentity: null,
      displayName: "Editor",
    },
  },
  {
    platform: "linux",
    identity: {
      platform: "linux",
      desktopId: "editor.desktop",
      packageIdentity: "deb:editor",
      executableIdentity: "/bin/editor",
      displayName: "Editor",
    },
  },
  { platform: "ios", identity: null },
  { platform: "android", identity: null },
] as const)("never lends $platform shared input by inheritance", async ({ platform, identity }) => {
  await db
    .updateTable("devices")
    .set({ platform, kind: identity ? "computer" : "phone" })
    .where("id", "=", deviceId)
    .execute();
  await save({ kind: "device", deviceId, access: "allow" });
  const target = identity
    ? { kind: "app" as const, deviceId, app: identity }
    : { kind: "screen" as const, deviceId };
  const store = new IntegrationPlatformStore(db);
  const connection = async () =>
    (await rows()).find(
      (c) =>
        c.integrationDefinitionId ===
        (identity ? "macos-app" : platform === "ios" ? "iphone-screen" : "android-phone"),
    )!;
  await save({ ...target, rule: "allow" });
  const { id, status } = await connection();
  expect(status).toBe("connected");
  for (const rule of [null, "refuse", "ask"] as const) {
    await save({ ...target, rule });
    expect(await connection()).toMatchObject({ id, status: "paused" });
    const tools = await store.listCallableTools({ kind: "person", ownerUserId: fixture.userId });
    expect(tools.filter((t) => t.grant.connectionId === id)).toEqual([]);
  }
});

it.each(["android", "ios"] as const)(
  "turns a %s phone's apps on with its screen only when the screen is newly allowed",
  async (platform) => {
    await db
      .updateTable("devices")
      .set({ platform, kind: "phone" })
      .where("id", "=", deviceId)
      .execute();
    await save({ kind: "device", deviceId, access: "ask" });
    const appsOff = async () => {
      const { accessPolicy } = await policy();
      await db.transaction().execute((tx) =>
        compileDeviceAccess(tx, deviceId, {
          policy: editedDevicePolicy(accessPolicy, { apps: false }),
        }),
      );
    };
    await appsOff();
    const widens = vi.fn(async () => {});
    const allowed = await save({ kind: "screen", deviceId, rule: "allow" }, { widens });
    expect(widens).toHaveBeenCalledOnce();
    expect(allowed.result.decision).toBe("allow");
    expect(deviceAccess((await policy()).accessPolicy).apps).toBe(true);
    // Allowed already: saving it again neither turns the apps the person turned off back on, nor
    // asks.
    await appsOff();
    const again = await save({ kind: "screen", deviceId, rule: "allow" }, { widens });
    expect(widens).toHaveBeenCalledOnce();
    expect(again.result.decision).toBe("refuse");
    expect(deviceAccess((await policy()).accessPolicy).apps).toBe(false);
  },
);

it("clears every choice Reset counts, a limit on tools included, as a widening", async () => {
  await save({ kind: "device", deviceId, access: "allow" });
  await save({ ...calendar, tools: { kind: "readOnly" } });
  const before = (await rows()).find((r) => r.integrationDefinitionId === "apple-calendar")!;
  expect(before).toMatchObject({ computerAccess: "read", status: "connected" });
  const widens = vi.fn(async () => {});
  await save({ kind: "device", deviceId, access: "allow", reset: true }, { widens });
  expect(widens).toHaveBeenCalledOnce();
  expect((await rows()).find((r) => r.id === before.id)).toMatchObject({
    computerAccess: "read-write",
    computerRule: null,
    computerTools: null,
    status: "connected",
  });
});
it("starts and stops a computer's watches as Run tasks here changes", async () => {
  // The fixture's runner, as the one that runs this device (a Linux one, which brings no plugins)
  // rather than the main computer.
  await db.updateTable("devices").set({ platform: "linux" }).where("id", "=", deviceId).execute();
  await db
    .updateTable("deviceDrivers")
    .set({ deviceId })
    .where("runnerId", "=", fixture.runnerId)
    .where("role", "=", "self")
    .execute();
  await save({ kind: "files", deviceId, rule: "allow", runTasks: false });
  reactions.length = 0;
  await save({ kind: "files", deviceId, rule: "allow", runTasks: true });
  expect(reactions).toContainEqual({
    type: "watchesChanged",
    environmentId: fixture.environmentId,
  });
});
