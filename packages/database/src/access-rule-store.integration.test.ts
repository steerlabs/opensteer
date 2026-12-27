import { ofNoCompany } from "./company.test-support.js";
import { storeDevicePolicy } from "./device-policy.test-support.js";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  createId,
  DeviceIdSchema,
  type AccessDecision,
  type AgentGrant,
  type DeviceReachRule,
} from "@opensteer/core";
import { deviceAccess, type AccessChange, type AccessSetCommand } from "@opensteer/protocol";
import { afterEach, beforeEach, expect, it } from "vitest";
import { createDatabase } from "./connection.js";
import { cloneTestDatabase, type TestDatabase } from "./test-database.test-support.js";
import { seedPersonalFixture } from "./personal-fixture.test-support.js";
import { seedDevice } from "./device-approvals.test-support.js";
import { installPersonalMutationHooks } from "./personal-mutation.js";
import { accessRuleChange, setAccessRule } from "./access-rule-store.js";
import { compileDeviceAccess, editedDevicePolicy } from "./device-access-compiler.js";
import { lentDeviceThings } from "./device-things.js";
import { setDeviceKeepAwake } from "./machine-store.js";
import { accessSubject, reachesAccessTarget } from "./access-target.js";
import { OpensteerStore } from "./store.js";

let clone: TestDatabase;
let db: ReturnType<typeof createDatabase>;
const reactions: unknown[] = [];
let fixture: Awaited<ReturnType<typeof seedPersonalFixture>>;
const deviceId = DeviceIdSchema.parse(`dev_${randomUUID()}`);
const app = { bundleId: "com.example.Editor", teamId: null, displayName: "Editor" };
const target = { kind: "app" as const, deviceId, app };
const calendar = { kind: "calendar" as const, deviceId };
beforeEach(async () => {
  clone = await cloneTestDatabase("host");
  db = ofNoCompany(createDatabase({ connectionString: clone.url }));
  fixture = await seedPersonalFixture(db, "/tmp/permission-home");
  await seedDevice(db, { id: deviceId, name: "Studio", ownerUserId: fixture.userId });
  installPersonalMutationHooks(db, {
    wake() {},
    react: (reaction) => void reactions.push(reaction),
    onFailure(error) {
      throw error;
    },
  });
});
afterEach(async () => {
  await db.destroy();
  await clone.drop();
});
function save(change: AccessChange, options: { key?: string; expectedRevision?: string } = {}) {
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
  });
}
const rows = () =>
  db.selectFrom("deviceRules").selectAll().where("deviceId", "=", deviceId).execute();
const policy = () =>
  db
    .selectFrom("devices")
    .select(["accessPolicy", "accessPolicyRevision"])
    .where("id", "=", deviceId)
    .executeTakeFirstOrThrow();
it("computes effective app access for every policy combination without materializing inheritance", async () => {
  await save({ ...target, rule: "allow" });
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

            expect(await rows()).toHaveLength(rule === null ? 0 : 1);
            expect(
              (await accessSubject(db, fixture.userId, target))?.rule.decision === "allow",
            ).toBe(allowed);
          }
}, 480_000);
it("keeps a named grant through refusal, replay and stale revisions", async () => {
  await save({ kind: "device", deviceId, access: "allow" });
  await save({ ...target, rule: null });
  const ownerUserId = fixture.userId;
  const grant: AgentGrant = {
    scope: "selected",
    tasks: false,
    resources: [
      {
        kind: "device-thing",
        deviceId,
        thing: "app:macos:com.example.editor",
        app,
        access: "read-write",
      },
    ],
  };
  await save({ ...target, rule: "refuse" });
  expect(await lentDeviceThings(db, ownerUserId, grant)).toHaveLength(0);
  expect(reachesAccessTarget(grant, target, await rows())).toBe(true);
  expect(reachesAccessTarget(grant, calendar, await rows())).toBe(false);
  const options = { key: randomUUID() };
  const first = await save({ ...target, rule: null }, options);
  expect(await save({ ...target, rule: null }, options)).toEqual({
    result: first.result,
    effects: null,
    plugin: null,
  });
  expect(
    (await save({ ...target, rule: "refuse" }, { expectedRevision: "1" })).result.outcome,
  ).toBe("conflict");
  expect(await rows()).toEqual([]);
  await save({ ...target, rule: "allow" });
  expect(await lentDeviceThings(db, ownerUserId, grant)).toHaveLength(1);
});
it("preserves the old form's invisible choices and never opens a main computer's closed SSH door", async () => {
  const store = new OpensteerStore(db);
  const home = DeviceIdSchema.parse(fixture.runnerId);
  await storeDevicePolicy(store, home, {
    reach: "nobody",
    commands: false,
    forwarding: false,
    shares: [],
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
  await storeDevicePolicy(store, deviceId, { ...old, browser: false });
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

  await save({ ...target, rule: "allow" });
  // An iPhone's Photos and the rest follow the phone; what acts as the person never does.
  const lent = async () =>
    (await lentDeviceThings(db, fixture.userId, { scope: "everything" })).filter(
      ({ app, thing }) => app || thing === "screen",
    );
  expect(await lent()).toHaveLength(1);
  for (const rule of [null, "refuse", "ask"] as const) {
    await save({ ...target, rule });
    expect(await lent()).toHaveLength(0);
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
    const allowed = await save({ kind: "screen", deviceId, rule: "allow" });
    expect(allowed.result.decision).toBe("allow");
    expect(deviceAccess((await policy()).accessPolicy).apps).toBe(true);
    // Allowed already: saving it again neither turns the apps the person turned off back on, nor
    // asks.
    await appsOff();
    const again = await save({ kind: "screen", deviceId, rule: "allow" });
    expect(again.result.decision).toBe("refuse");
    expect(deviceAccess((await policy()).accessPolicy).apps).toBe(false);
  },
);

it("tells what a change gives by the comparison that saves it", async () => {
  await save({ kind: "device", deviceId, access: "ask", reset: true });
  const documents = [{ mode: "read" as const, path: "/Users/alex/Documents" }];
  const changes: [AccessChange, gives: boolean, differs?: false][] = [
    [{ kind: "device", deviceId, access: "allow" }, true],
    [{ kind: "device", deviceId, access: "allow" }, false, false],
    [{ kind: "apps", deviceId, rule: "refuse" }, false],
    // Only the apps picked, and none is yet.
    [{ kind: "apps", deviceId, rule: "selected" }, true],
    [{ ...target, rule: "allow" }, true],
    [{ ...target, rule: "refuse" }, false],
    [{ kind: "device", deviceId, access: "none" }, false],
    // It counts once the device is on again.
    [{ ...target, rule: "allow" }, true, false],
    [{ kind: "device", deviceId, access: "ask" }, true],
    // The app that is allowed asks again, and every other one may be asked for.
    [{ kind: "device", deviceId, access: "ask", reset: true }, true],
    [{ kind: "files", deviceId, rule: "selected", folders: documents }, true],
    [{ kind: "files", deviceId, rule: "selected", folders: [] }, false],
  ];
  for (const [change, gives, differs = true] of changes) {
    const said = JSON.stringify(change);
    const compared = await accessRuleChange(db, fixture.userId, change);
    expect(compared?.gives, said).toBe(gives);
    expect(!isDeepStrictEqual(compared?.before, compared?.after), said).toBe(differs);
    expect(compared?.revision, said).toBe(String((await policy()).accessPolicyRevision));
    const faces: string[] = [];
    const idempotencyKey = randomUUID();
    await setAccessRule(
      db,
      { type: "access.set", change, idempotencyKey },
      {
        ownerUserId: fixture.userId,
        identity: {
          type: "access.set",
          idempotencyKey,
          requestedBy: fixture.userId,
          authoritySource: { kind: "person" },
          request: { change },
          face: async (_, { face }) => void faces.push(face),
        },
      },
    );
    expect(faces, said).toEqual([gives ? "approve" : "narrow"]);
  }
  // What can't be saved does nothing.
  expect(await accessRuleChange(db, fixture.userId, { ...calendar, rule: "allow" })).toBeNull();
  // The folders that stay are said, and the tools a thing keeps with another decision.
  await save({ kind: "files", deviceId, rule: "selected", folders: documents });
  await save({ kind: "files", deviceId, rule: "ask" });
  const back = { kind: "files", deviceId, rule: "selected" } as const;
  expect((await accessRuleChange(db, fixture.userId, back))?.after).toContainEqual({
    thing: { kind: "files", deviceId },
    decision: "selected",
    tools: [],
    folders: documents,
  });
  // All files and commands bring the tasks back that ran there before.
  await save({ kind: "files", deviceId, rule: "allow", runTasks: true });
  await save({ kind: "files", deviceId, rule: "ask" });
  const files = { kind: "files", deviceId, rule: "allow" } as const;
  const tasks = await accessRuleChange(db, fixture.userId, files);
  const thing = { kind: "tasks", deviceId } as const;
  expect(tasks?.before).toContainEqual({ thing, decision: "refuse", tools: [] });
  expect(tasks?.after).toContainEqual({ thing, decision: "allow", tools: [] });
});
it("saves nothing over a choice made since the person said yes", async () => {
  const reset = { kind: "device", deviceId, access: "ask", reset: true } as const;
  const approve = async (compared: string | undefined) => {
    const idempotencyKey = randomUUID();
    const saved = await setAccessRule(
      db,
      { type: "access.set", change: reset, idempotencyKey },
      {
        ownerUserId: fixture.userId,
        identity: {
          type: "access.set",
          idempotencyKey,
          requestedBy: fixture.userId,
          authoritySource: { kind: "person" },
          request: { change: reset },
        },
        compared,
      },
    );
    return saved.result.outcome;
  };
  const read = async () => (await accessRuleChange(db, fixture.userId, reset))?.compared;
  await save({ kind: "device", deviceId, access: "ask" });
  for (const since of [
    { ...target, rule: "refuse" },
    // Off, the device answers the same for all of them: what was chosen is still a choice.
    { kind: "device", deviceId, access: "none" },
    { ...target, rule: "ask" },
  ] as const) {
    const compared = await read();
    await save(since);
    expect(await approve(compared), JSON.stringify(since)).toBe("conflict");
    expect(await rows()).toMatchObject([{ rule: expect.any(String) }]);
  }
  // What gives agents nothing is no choice about them, though it is saved in the same place.
  const compared = await read();
  await setDeviceKeepAwake(db, { deviceId, ownerId: fixture.userId, on: true });
  expect(await read()).toBe(compared);
  expect(await approve(compared)).toBe("saved");
  expect(await rows()).toEqual([]);
});
it("clears a tool limit on reset and advances the revision", async () => {
  await db
    .updateTable("devices")
    .set({ platform: "ios", kind: "phone" })
    .where("id", "=", deviceId)
    .execute();
  await save({ kind: "device", deviceId, access: "allow" });
  await save({ kind: "photos", deviceId, tools: { kind: "readOnly" } });
  expect(await rows()).toMatchObject([{ thing: "photos", access: "read" }]);
  const before = await policy();
  await save({ kind: "device", deviceId, access: "allow", reset: true });
  expect(await rows()).toEqual([]);
  expect((await policy()).accessPolicyRevision).toBeGreaterThan(before.accessPolicyRevision);
});
it("keeps what belongs to a phone on the phone, and a plugin's rule on the plugin", async () => {
  // A Mac's calendar is a plugin, so the Mac has none of its own.
  await expect(save({ ...calendar, rule: "allow" })).rejects.toMatchObject({ code: "bad_request" });
  await db
    .updateTable("devices")
    .set({ platform: "ios", kind: "phone" })
    .where("id", "=", deviceId)
    .execute();
  await save({ kind: "device", deviceId, access: "ask" });
  await save({ ...calendar, rule: "allow", tools: { kind: "selected", names: ["list_events"] } });
  // The decision alone leaves the tools as they were.
  await save({ ...calendar, rule: "refuse" });
  expect(await accessSubject(db, fixture.userId, calendar)).toMatchObject({
    name: "Studio",
    rule: { decision: "refuse", tools: { kind: "selected", names: ["list_events"] } },
  });
  const grant: AgentGrant = {
    scope: "selected",
    tasks: false,
    resources: [{ kind: "device-thing", deviceId, thing: "calendar", access: "read" }],
  };
  expect(reachesAccessTarget(grant, calendar, [])).toBe(true);
  expect(reachesAccessTarget(grant, { kind: "photos", deviceId }, [])).toBe(false);
  // A name from before is no plugin on this phone: it reads as nothing, and saves nothing.
  const former = {
    kind: "plugin" as const,
    pluginId: "apple-calendar",
    source: { kind: "device" as const, deviceId },
  };
  expect(await accessSubject(db, fixture.userId, former)).toBeNull();
  await expect(save({ ...former, rule: "allow" })).rejects.toMatchObject({ code: "not_found" });
});
it("keeps a Mac awake without touching what agents may use", async () => {
  await save({ kind: "device", deviceId, access: "ask" });
  const before = await policy();
  const set = (on: boolean) => setDeviceKeepAwake(db, { deviceId, ownerId: fixture.userId, on });
  await set(true);
  expect(await policy()).toEqual({
    ...before,
    accessPolicy: { ...before.accessPolicy, keepAwakeWhilePluggedIn: true },
  });
  await set(false);
  expect((await policy()).accessPolicy.keepAwakeWhilePluggedIn).toBe(false);
  await expect(
    setDeviceKeepAwake(db, { deviceId, ownerId: createId("user"), on: true }),
  ).rejects.toMatchObject({ code: "not_found" });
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
