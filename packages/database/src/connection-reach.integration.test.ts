import { randomUUID } from "node:crypto";
import {
  AgentGrantSchema,
  createId,
  deviceThingKey,
  type AgentConnectionId,
  type AgentGrant,
  type DeviceId,
} from "@opensteer/core";
import { machineAccessPolicyDefault, type MachineAccessPolicy } from "@opensteer/protocol";
import { sql } from "kysely";
import { expect } from "vitest";
import { AgentConnectionStore } from "./agent-connection-store.js";
import { stopAgent, resumeAgent } from "./agent-work-store.js";
import { storeDevicePolicy } from "./device-policy.test-support.js";
import { readConnectionReach } from "./resource-access.js";
import { personalComputerGrant } from "./runner-store.js";
import {
  describeStore,
  enrollTestRunner,
  type StoreFixture,
} from "./store.integration.test-support.js";

/** A Mac the person lets agents use, its browser, apps, files and commands. */
const allowed: MachineAccessPolicy = {
  ...machineAccessPolicyDefault,
  use: true,
  browser: true,
  apps: true,
  reach: "owner",
  commands: true,
};

/** The main computer and a Mac, each with a browser, and one connection with what it is given. */
async function setup(fixture: StoreFixture) {
  const { store, database } = fixture;
  const { userId } = await fixture.createRunFixture("connection-reach");
  const home = await fixture.enrollBrowserRunner(userId, "Home");
  await fixture.enablePersonalRemoteAccess();
  const mac = createId("runner");
  await enrollTestRunner(store, {
    createdBy: userId,
    environmentId: createId("environment"),
    runnerId: mac,
    runnerKind: "local",
    name: "Studio Mac",
    tokenSuffix: mac,
    allowedModules: personalComputerGrant,
    modules: { browser: { runtimeId: mac, wireVersion: 2 } },
  });
  const browser = async (name: string, homeRunnerId: string) => {
    const id = `bpr_${randomUUID()}`;
    await database
      .insertInto("browserProfiles")
      .values({ id, ownerId: userId, name, homeRunnerId, purpose: "person" } as never)
      .execute();
    return id;
  };
  const at = {
    home: await store.requireSelfDeviceId(home),
    mac: await store.requireSelfDeviceId(mac),
    onHome: await browser("On the main computer", home),
    onMac: await browser("On the Mac", mac),
    inCloud: await browser("In the cloud", home),
  };
  await database
    .updateTable("browserProfiles")
    .set({ hostedBrowserId: "cloud-1" })
    .where("id", "=", at.inCloud as never)
    .execute();
  await storeDevicePolicy(store, at.mac, allowed);
  const connections = new AgentConnectionStore(database);
  const { id } = await connections.create({
    userId,
    label: "ChatGPT",
    clientName: "ChatGPT",
    accessMode: "approval-required",
    resource: "http://localhost/mcp",
    expiresAt: new Date(Date.now() + 60_000),
    grant: AgentGrantSchema.parse({ scope: "selected", tasks: false, resources: [] }),
  });
  await connections.connect(id, { accessHash: `hash-${id}` });
  const give = (grant: object) =>
    database
      .updateTable("agentConnections")
      .set({ grant: sql`${JSON.stringify(AgentGrantSchema.parse(grant))}::jsonb` as never })
      .where("id", "=", id)
      .execute();
  /** The names of what the connection reaches, in one order. */
  const reached = async () => {
    const reach = await readConnectionReach(database, userId);
    const all = [
      ...reach.browsers.map(({ profileId, connectionIds }) => [profileId, connectionIds] as const),
      ...reach.devices.map(({ deviceId, connectionIds }) => [deviceId, connectionIds] as const),
    ];
    // Everything is answered for, whether or not anyone reaches it.
    expect(all.map(([key]) => key)).toEqual(expect.arrayContaining(Object.values(at)));
    return Object.entries(at).flatMap(([name, key]) =>
      all.some(([held, by]) => held === key && by.includes(id)) ? [name] : [],
    );
  };
  return { ...fixture, userId, id: id as AgentConnectionId, at, give, reached };
}
const selected = (resources: object[], more: object = {}): AgentGrant =>
  ({ scope: "selected", tasks: false, resources, ...more }) as AgentGrant;

describeStore("who can reach each browser and device", (it) => {
  it("shows a dedicated browser only to the maker and agents named on it", async ({
    storeFixture,
  }) => {
    const { userId, at, database, give, reached } = await setup(storeFixture);
    const { connection } = await new AgentConnectionStore(database).createToken({
      userId,
      connectionId: "mcn_" + crypto.randomUUID(),
      label: "Maker",
      accessMode: "full-access",
      grant: { scope: "everything" },
      tokenHash: crypto.randomUUID(),
    });
    await database
      .updateTable("browserProfiles")
      .set({ madeForConnectionId: connection.id })
      .where("id", "=", at.inCloud as never)
      .execute();
    const device = { kind: "device", deviceId: at.home };
    for (const grant of [{ scope: "everything" }, selected([device])]) {
      await give(grant);
      expect.soft(await reached()).not.toContain("inCloud");
      expect
        .soft(
          (await readConnectionReach(database, userId)).browsers.find(
            (b) => b.profileId === at.inCloud,
          )?.connectionIds,
        )
        .toEqual([connection.id]);
    }
    await give(selected([device, { kind: "browser-profile", profileId: at.inCloud }]));
    expect(await reached()).toContain("inCloud");
    await give({ scope: "everything" });
    await database
      .updateTable("agentConnections")
      .set({ revokedAt: new Date() })
      .where("id", "=", connection.id)
      .execute();
    expect(await reached()).not.toContain("inCloud");
  });

  it("distinguishes direct access without review from access through task files", async ({
    storeFixture,
  }) => {
    const f = await setup(storeFixture);
    const id = f.at.onHome;
    const direct = async () =>
      (await readConnectionReach(f.database, f.userId)).browsers.find((b) => b.profileId === id)
        ?.withoutAsking;
    await f.database
      .updateTable("browserProfiles")
      .set({ madeForConnectionId: f.id })
      .where("id", "=", id as never)
      .execute();
    await f.give(selected([], { tasks: true }));
    expect(await direct()).toEqual([]);
    await f.give(selected([{ kind: "browser-profile", profileId: id }]));
    expect(await direct()).toEqual([f.id]);
    await f.database
      .updateTable("browserProfiles")
      .set({ madeForConnectionId: null })
      .where("id", "=", id as never)
      .execute();
    expect(await direct()).toEqual([]);
    await f.database
      .updateTable("agentConnections")
      .set({ accessMode: "full-access" })
      .where("id", "=", f.id)
      .execute();
    expect(await direct()).toEqual([f.id]);
  });
  it("names one for what it was given, and for nothing else", async ({ storeFixture }) => {
    const f = await setup(storeFixture);
    const { mac, home, onMac, inCloud } = f.at;
    expect(await f.reached()).toEqual([]);
    await f.give(selected([{ kind: "browser-profile", profileId: inCloud }]));
    expect(await f.reached()).toEqual(["inCloud"]);
    await f.give(selected([{ kind: "browser-profile", profileId: onMac }]));
    expect(await f.reached()).toEqual(["onMac"]);
    for (const kind of ["device-apps", "guest-browser"]) {
      await f.give(selected([{ kind, deviceId: mac }]));
      expect(await f.reached()).toEqual(["mac"]);
    }
    await f.give({ scope: "everything" });
    expect(await f.reached()).toEqual(["home", "mac", "onHome", "onMac", "inCloud"]);
    // Files never hold the computer that hosts the Home.
    await f.give(selected([], { files: [home] }));
    expect(await f.reached()).toEqual([]);
  });

  it("counts the browsers on a computer with the computer, and with its files and commands", async ({
    storeFixture,
  }) => {
    const f = await setup(storeFixture);
    await f.give(selected([{ kind: "device", deviceId: f.at.mac }]));
    expect(await f.reached()).toEqual(["mac", "onMac"]);
    await f.give(selected([], { files: [f.at.mac] }));
    expect(await f.reached()).toEqual(["mac", "onMac"]);
  });

  it("keeps only other computers in file access at consent and token creation", async ({
    storeFixture,
  }) => {
    const { at, database, userId } = await setup(storeFixture);
    const store = new AgentConnectionStore(database);
    const input = {
      userId,
      label: "Helper",
      accessMode: "auto",
      grant: AgentGrantSchema.parse(selected([], { files: [at.home, at.mac], tasks: true })),
    } as const;
    const consent = await store.create({
      ...input,
      clientName: input.label,
      resource: "https://home.test/mcp",
    });
    const token = await store.createToken({
      ...input,
      connectionId: createId("agentConnection"),
      tokenHash: randomUUID(),
    });
    for (const connection of [consent, token.connection]) {
      expect(connection.grant).toEqual(selected([], { files: [at.mac], tasks: true }));
    }
  });

  it("drops the main computer from a legacy file grant on save", async ({ storeFixture }) => {
    const f = await setup(storeFixture);
    const grant = selected([], { files: [f.at.home, f.at.mac].sort() });
    await f.give(grant);
    const store = new AgentConnectionStore(f.database);
    const renamed = await store.update(f.userId, {
      connectionId: f.id,
      expectedRevision: 1,
      label: "Renamed",
    });
    expect(renamed.connection).toMatchObject({ grantRevision: 1, grant });
    const { connection } = await store.update(f.userId, {
      connectionId: f.id,
      expectedRevision: 1,
      grant,
    });
    expect(connection.grant).toMatchObject({ files: [f.at.mac] });
  });
  it("counts a task as the main computer's files and commands, not a browser in the cloud", async ({
    storeFixture,
  }) => {
    const f = await setup(storeFixture);
    await f.give(selected([], { tasks: true }));
    expect(await f.reached()).toEqual(["home", "onHome"]);
  });

  it("follows the device's own switches, and never closes the main computer", async ({
    storeFixture,
  }) => {
    const f = await setup(storeFixture);
    const policy = (edit: object) =>
      storeDevicePolicy(f.store, f.at.mac as DeviceId, { ...allowed, ...edit });
    await f.give({ scope: "everything" });
    await policy({ use: false });
    expect(await f.reached()).toEqual(["home", "onHome", "inCloud"]);
    // The person's own tasks are kept off it as well.
    const { devices, browsers } = await readConnectionReach(f.database, f.userId);
    const own = (rows: readonly { readonly tasks: boolean }[]) =>
      rows.filter(({ tasks }) => !tasks);
    expect(own(devices)).toEqual([expect.objectContaining({ deviceId: f.at.mac })]);
    expect(own(browsers)).toEqual([expect.objectContaining({ profileId: f.at.onMac })]);
    await policy({ apps: false });
    await f.give(selected([{ kind: "device-apps", deviceId: f.at.mac }]));
    expect(await f.reached()).toEqual([]);
    await policy({ browser: false, reach: "nobody", commands: false });
    await f.give(selected([{ kind: "browser-profile", profileId: f.at.onMac }]));
    expect(await f.reached()).toEqual([]);
    // As an earlier release stored it, tasks on and files off: a task there has its files anyway.
    await f.database
      .updateTable("devices")
      .set({
        accessPolicy:
          sql`access_policy || '{"use":true,"agents":true,"browser":false}'::jsonb` as never,
      })
      .where("id", "=", f.at.mac as DeviceId)
      .execute();
    await f.give(selected([], { files: [f.at.mac] }));
    expect(await f.reached()).toEqual([]);
    await f.give(selected([], { files: [f.at.mac], tasks: true }));
    expect(await f.reached()).toEqual(["home", "mac", "onHome", "onMac"]);
    // Its browser is off, and its files hold that browser's own.
    await policy({ browser: false });
    await f.give(selected([], { files: [f.at.mac] }));
    expect(await f.reached()).toEqual(["mac", "onMac"]);
  });

  it("reads one app by its own rule there, and nothing from a plugin that is gone", async ({
    storeFixture,
  }) => {
    const f = await setup(storeFixture);
    const app = { bundleId: "com.example.notes", displayName: "Notes", teamId: null };
    const thing = deviceThingKey(app);
    await f.give(
      selected([{ kind: "device-thing", deviceId: f.at.mac, thing, app, access: "read-write" }]),
    );
    expect(await f.reached()).toEqual(["mac"]);
    await f.database
      .insertInto("deviceRules")
      .values({
        deviceId: f.at.mac,
        thing,
        app: JSON.stringify(app),
        rule: "refuse",
        access: "read-write",
      } as never)
      .execute();
    expect(await f.reached()).toEqual([]);
    const pluginId = `plg_${randomUUID()}`;
    await f.give(
      selected([
        {
          kind: "plugin",
          target: { kind: "installed", pluginId, deviceId: f.at.mac },
          access: "read-write",
        },
      ]),
    );
    expect(await f.reached()).toEqual([]);
  });

  it("leaves out whoever the person stopped, until they resume", async ({ storeFixture }) => {
    const f = await setup(storeFixture);
    await f.give(selected([{ kind: "browser-profile", profileId: f.at.onMac }]));
    await stopAgent(f.database, { userId: f.userId, connectionId: f.id });
    expect(await f.reached()).toEqual([]);
    await resumeAgent(f.database, { userId: f.userId, connectionId: f.id });
    expect(await f.reached()).toEqual(["onMac"]);
    await f.database
      .updateTable("agentConnections")
      .set({ expiresAt: new Date(Date.now() - 1_000) })
      .where("id", "=", f.id)
      .execute();
    expect(await f.reached()).toEqual([]);
  });
});
