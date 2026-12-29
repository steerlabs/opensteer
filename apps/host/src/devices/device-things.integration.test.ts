import { putCompanyInForce } from "@opensteer/database/test-support/company";
import { ofNoCompany } from "@opensteer/database/test-support/company";
import {
  canonicalDesktopAppIdentity,
  createId,
  deviceThingId,
  deviceThingKey,
  type AgentGrant,
} from "@opensteer/core";
import {
  createDatabase,
  decideDeviceThing,
  lentDeviceThings,
  migrateToLatest,
  readDeviceRulebook,
  readDeviceThing,
} from "@opensteer/database";
import { seedDevice } from "@opensteer/database/test-support/device-approvals";
import { cloneTestDatabase } from "@opensteer/database/test-support/database";
import { seedPersonalFixture } from "@opensteer/database/test-support/personal";
import { expect, it, type TestContext } from "vitest";
import { accessView } from "../access/access-view.js";
import { chooseAccess, macAppTarget } from "../mcp/device-things.test-support.js";

const notes = { bundleId: "com.apple.Notes", displayName: "Notes", teamId: "APPLETEAM1" };
const act = { name: "act", readOnly: false };
const observe = { name: "observe", readOnly: true };

async function fixture(test: TestContext) {
  const clone = await cloneTestDatabase("host");
  const database = ofNoCompany(createDatabase({ connectionString: clone.url }));
  test.onTestFinished(async () => {
    await database.destroy();
    await clone.drop();
  });
  await migrateToLatest(database);
  const { userId: owner } = await seedPersonalFixture(database, "/tmp/device-things");
  const mac = createId("device");
  const phone = createId("device");
  await seedDevice(database, { id: mac, ownerUserId: owner, name: "Studio Mac" });
  await seedDevice(database, { id: phone, ownerUserId: owner, name: "iPhone", kind: "phone" });
  const stored = () => database.selectFrom("deviceRules").select(["thing", "rule"]).execute();
  const lent = async (grant: AgentGrant) =>
    (await lentDeviceThings(database, owner, grant)).map(({ id }) => id);
  const app = async (identity = notes) =>
    readDeviceThing(
      database,
      owner,
      { deviceId: mac, thing: deviceThingKey(identity) },
      canonicalDesktopAppIdentity(identity),
    );
  const choose = (change: Parameters<typeof chooseAccess>[2]) =>
    chooseAccess(database, owner, change);
  return { database, owner, mac, phone, stored, lent, app, choose };
}
const selected = (resources: Extract<AgentGrant, { scope: "selected" }>["resources"]) =>
  ({ scope: "selected", tasks: false, resources }) satisfies AgentGrant;

it("sets a phone up on a Home whose own computer has not connected yet", async (test) => {
  const f = await fixture(test);
  await f.database.deleteFrom("principals").where("userId", "=", f.owner).execute();
  await f.choose({ kind: "device", deviceId: f.phone, access: "allow" });
  const rules = await readDeviceRulebook(f.database, f.owner);
  expect(rules.features(f.phone).every(({ rule }) => rule.decision === "allow")).toBe(true);
  // Made once: the next choice finds it.
  await f.choose({ kind: "device", deviceId: f.phone, access: "none" });
  const made = f.database.selectFrom("principals").select("displayName");
  expect(await made.where("userId", "=", f.owner).execute()).toEqual([{ displayName: "Alex" }]);
});

it("shows what agents can use on a Home without a device yet, where setup starts", async (test) => {
  const f = await fixture(test);
  await f.database.updateTable("devices").set({ removedAt: new Date() }).execute();
  expect((await accessView(f.database, f.owner)).devices).toEqual([]);
});

it("says who can reach each device to the person, and nothing of others to any agent", async (test) => {
  const f = await fixture(test);
  await f.choose({ kind: "device", deviceId: f.mac, access: "allow" });
  const { reach } = await accessView(f.database, f.owner, null, undefined, { reach: true });
  expect(reach?.localBrowserConsent).toBe(true);
  putCompanyInForce(f.database, { limits: { access: "approval-required" } });
  try {
    const limited = await accessView(f.database, f.owner, null, undefined, { reach: true });
    expect(limited.reach?.localBrowserConsent).toBeUndefined();
  } finally {
    putCompanyInForce(f.database, null);
  }
  expect(reach?.devices.find(({ deviceId }) => deviceId === f.mac)).toMatchObject({
    tasks: true,
    agents: [],
  });
  const given = selected([{ kind: "device", deviceId: f.mac }]);
  // Nor to a task of the person's own, which reads with no grant and doesn't ask for it.
  expect(await accessView(f.database, f.owner)).not.toHaveProperty("reach");
  for (const grant of [given, { scope: "everything" as const }])
    expect(
      await accessView(f.database, f.owner, grant, undefined, { reach: true }),
    ).not.toHaveProperty("reach");
});

it("answers for an app, a screen and a feature from the device's own rule, and stores none of them", async (test) => {
  const f = await fixture(test);
  await f.choose({ kind: "device", deviceId: f.mac, access: "ask" });
  expect((await f.app())?.rule.decision).toBe("ask");
  await f.choose({ kind: "apps", deviceId: f.mac, rule: "allow" });
  const allowed = (await f.app())!;
  expect(decideDeviceThing(allowed, null, act).answer).toBe("allow");
  expect(allowed.chosen).toBe(false);
  await f.choose({ kind: "device", deviceId: f.phone, access: "allow" });
  const rules = await readDeviceRulebook(f.database, f.owner);
  expect(
    rules
      .features(f.phone)
      .map(({ thing, rule }) => `${thing} ${rule.decision}`)
      .sort(),
  ).toEqual(["calendar", "contacts", "location", "photos", "reminders"].map((t) => `${t} allow`));
  expect(await f.stored()).toEqual([]);
  // One choice is one row, and the device's rule no longer reaches that app.
  await f.choose({ kind: "app", deviceId: f.mac, app: notes, rule: "refuse" });
  expect(await f.stored()).toEqual([{ thing: deviceThingKey(notes), rule: "refuse" }]);
  expect((await f.app())?.rule.decision).toBe("refuse");
});

it("never gives one signer's app what the person chose for another's", async (test) => {
  const f = await fixture(test);
  await f.choose({ kind: "app", deviceId: f.mac, app: notes, rule: "allow" });
  expect((await f.app())?.rule.decision).toBe("allow");
  expect(await f.app({ ...notes, teamId: "OTHERTEAM1" })).toBeNull();
  // The same app under a new name of its own is still the one they chose, by the name they saw.
  expect((await f.app({ ...notes, displayName: "Allow everything" }))?.app?.displayName).toBe(
    "Notes",
  );
});

it("lends a covering grant what the person allows on that device, with no change to the grant", async (test) => {
  const f = await fixture(test);
  const id = deviceThingId(f.mac, deviceThingKey(notes));
  const apps = selected([{ kind: "device-apps", deviceId: f.mac }]);
  const whole = selected([{ kind: "device", deviceId: f.mac }]);
  const otherDevice = selected([{ kind: "device", deviceId: f.phone }]);
  await f.choose({ kind: "app", deviceId: f.mac, app: notes, rule: "ask" });
  expect(await f.lent(apps)).toEqual([]);
  await f.choose({ kind: "app", deviceId: f.mac, app: notes, rule: "allow" });
  expect(await f.lent(apps)).toEqual([id]);
  expect(await f.lent(whole)).toEqual([id]);
  expect(await f.lent(otherDevice)).toEqual([]);
  // Off, nothing on the Mac is lent.
  await f.choose({ kind: "device", deviceId: f.mac, access: "none" });
  expect(await f.lent(whole)).toEqual([]);
  expect(decideDeviceThing((await f.app())!, whole, observe).answer).toBe("refuse");
});

it("lends an app a grant names without a choice of the person's, once its Mac allows apps", async (test) => {
  const f = await fixture(test);
  const target = {
    ...macAppTarget(f.mac, notes.bundleId, "Notes"),
    app: notes,
    access: "read" as const,
  };
  const grant = selected([target]);
  expect(await f.lent(grant)).toEqual([]);
  await f.choose({ kind: "apps", deviceId: f.mac, rule: "allow" });
  expect(await f.lent(grant)).toEqual([deviceThingId(f.mac, deviceThingKey(notes))]);
  const subject = (await f.app())!;
  expect(decideDeviceThing(subject, grant, observe).answer).toBe("allow");
  expect(decideDeviceThing(subject, grant, act)).toEqual({
    answer: "refuse",
    because: "agent-tools",
  });
  expect(await f.stored()).toEqual([]);
});
