import { createId, type RunnerId } from "@opensteer/core";
import type { SavedDeviceRules } from "@opensteer/protocol";
import { sql, type Kysely } from "kysely";
import { expect } from "vitest";
import { compileDeviceAccess, deviceRules } from "./device-access-compiler.js";
import { upsertSelfDeviceInTransaction } from "./device-inventory-store.js";
import { seedPersonalFixture } from "./personal-fixture.test-support.js";
import { rebindPersonalAgentHome } from "./personal-settings-store.js";
import { admitPluginHomeSource } from "./resource-access.js";
import type { DatabaseSchema } from "./schema.js";
import { describeStore } from "./store.integration.test-support.js";

const there = "/home/opensteer/Opensteer";

async function access(database: Kysely<DatabaseSchema>, runnerId: RunnerId) {
  const { id, accessPolicy } = await database
    .selectFrom("devices")
    .innerJoin("deviceDrivers", "deviceDrivers.deviceId", "devices.id")
    .select(["devices.id", "devices.accessPolicy"])
    .where("deviceDrivers.runnerId", "=", runnerId)
    .executeTakeFirstOrThrow();
  return { id, policy: accessPolicy, rules: deviceRules(accessPolicy) };
}

const choose = async (
  database: Kysely<DatabaseSchema>,
  runnerId: RunnerId,
  change: Partial<SavedDeviceRules>,
  shares?: readonly { mode: "read" | "read-write"; path: string }[],
) => {
  const { id, policy, rules } = await access(database, runnerId);
  await database.transaction().execute((tx) =>
    compileDeviceAccess(tx, id, {
      policy: {
        ...policy,
        ...(shares ? { shares: [...shares] } : {}),
        rules: { ...rules, ...change },
      },
    }),
  );
};

/** Opensteer after it moved: the Mac is one of the owner's devices, a computer just met is main. */
async function moved(database: Kysely<DatabaseSchema>) {
  const { userId, runnerId: mac } = await seedPersonalFixture(database, "/Users/me/Opensteer");
  const cloud = createId("runner");
  await sql`update runners set kind = 'local', owner_kind = 'user', owner_user_id = ${userId}
    where id = ${mac}`.execute(database);
  await sql`update devices set kind = 'computer', owner_kind = 'user', owner_user_id = ${userId}
    where id = (select device_id from device_drivers where runner_id = ${mac})`.execute(database);
  await sql`insert into runners select (jsonb_populate_record(r, jsonb_build_object(
      'id', ${cloud}::text, 'kind', 'main', 'owner_kind', 'deployment', 'owner_user_id', null,
      'public_key_fingerprint', 'cloud', 'enrollment_token_hash', 'cloud'))).*
    from runners r where id = ${mac}`.execute(database);
  await upsertSelfDeviceInTransaction(database, cloud);
  await database.updateTable("personalSettings").set({ agentHomeRebind: true }).execute();
  return {
    userId,
    mac,
    cloud,
    arrive: () =>
      database
        .transaction()
        .execute((tx) => rebindPersonalAgentHome(tx, { computerId: cloud, path: there })),
    publishes: async () =>
      (
        await admitPluginHomeSource(database, {
          actor: "person",
          ownerUserId: userId,
          agentConnection: null,
          mode: "full-access",
        })
      ).answer,
  };
}

describeStore("a main computer Opensteer moved to", (it) => {
  it("has its files open as they were on the computer Opensteer came from", async ({
    storeFixture: { database },
  }) => {
    const { mac, cloud, arrive, publishes } = await moved(database);
    expect((await access(database, cloud)).policy.reach).toBe("nobody");
    expect(await arrive()).toBe(true);
    const now = await access(database, cloud);
    expect(now.policy).toMatchObject({
      reach: "owner",
      commands: true,
      forwarding: true,
      shares: [{ mode: "read-write", path: there }],
    });
    expect(now.rules.preset).toBe("ask");
    expect((await access(database, mac)).rules.files).toBe("allow");
    // A plugin's page comes from Agent home there, and Settings has no switch that could open it.
    expect(await publishes()).toBe("now");
    expect(await arrive()).toBe(false);
  });

  it("carries the file share and a legacy live server in one move", async ({
    storeFixture: { database },
  }) => {
    const { userId, mac, cloud, arrive } = await moved(database);
    const folder = { computerId: mac, path: "/Users/me/Opensteer/apps/notes" };
    const server = { kind: "start", spec: { folder, command: "start" } };
    await database.transaction().execute(async (tx) => {
      await sql`insert into plugins
        (id, owner_id, name, source, latest_version, active_version, created_at, updated_at)
        values ('notes', ${userId}, 'Notes', '{"origin":"files"}', 1, 1, now(), now())`.execute(tx);
      await sql`insert into plugin_versions (plugin_id, version, server, created_at)
        values ('notes', 1, ${JSON.stringify(server)}::jsonb, now())`.execute(tx);
    });
    expect(await arrive()).toBe(true);
    expect((await access(database, cloud)).policy.shares).toEqual([
      { mode: "read-write", path: there },
    ]);
    const version = await database
      .selectFrom("pluginVersions")
      .select("server")
      .where("pluginId", "=", "notes")
      .executeTakeFirstOrThrow();
    expect(version.server).toMatchObject({ spec: { folder: "apps/notes" } });
  });

  it("opens no more than was open there", async ({ storeFixture: { database } }) => {
    const { mac, cloud, arrive, publishes } = await moved(database);
    await choose(database, mac, { files: "selected" }, [{ mode: "read", path: "/Users/me/notes" }]);
    await arrive();
    expect((await access(database, cloud)).policy).toMatchObject({
      reach: "owner",
      commands: false,
      forwarding: false,
      shares: [],
    });
    expect(await publishes()).toBe("now");
  });

  it("shares the new Agent home as the old one was shared, for reading alone too", async ({
    storeFixture: { database },
  }) => {
    const { mac, cloud, arrive } = await moved(database);
    await choose(database, mac, { files: "selected" }, [
      { mode: "read", path: "/Users/me/Opensteer" },
    ]);
    await arrive();
    expect((await access(database, cloud)).policy).toMatchObject({
      reach: "owner",
      commands: false,
      shares: [{ mode: "read", path: there }],
    });
  });

  it("follows what the former one allowed as a whole", async ({ storeFixture: { database } }) => {
    const { mac, cloud, arrive } = await moved(database);
    const { rules } = await access(database, mac);
    await choose(database, mac, { ...rules, preset: "allow", files: undefined });
    await arrive();
    expect((await access(database, cloud)).policy).toMatchObject({
      reach: "owner",
      commands: true,
    });
  });

  it("leaves a computer alone whose access was changed before", async ({
    storeFixture: { database },
  }) => {
    const { cloud, arrive } = await moved(database);
    await choose(database, cloud, { apps: "refuse" });
    await arrive();
    expect((await access(database, cloud)).policy.reach).toBe("nobody");
  });

  it("stays shut where the former one was", async ({ storeFixture: { database } }) => {
    const { mac, cloud, arrive, publishes } = await moved(database);
    await choose(database, mac, { files: "refuse" });
    await arrive();
    expect((await access(database, cloud)).policy.reach).toBe("nobody");
    expect(await publishes()).toBe("not_found");
  });

  it("keeps what the person had decided on the computer it moved to", async ({
    storeFixture: { database },
  }) => {
    const { cloud, arrive } = await moved(database);
    await choose(database, cloud, { files: "refuse" });
    await arrive();
    expect((await access(database, cloud)).rules.files).toBe("refuse");
  });
});
