import { ofNoCompany } from "@opensteer/database/test-support/company";
import { randomUUID } from "node:crypto";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDatabase, migrateToLatest, type DatabaseSchema } from "@opensteer/database";
import { cloneTestDatabase, type TestDatabase } from "@opensteer/database/test-support/database";
import { seedDevice } from "@opensteer/database/test-support/device-approvals";
import {
  beforePluginCutover,
  seedDeviceApproval,
} from "@opensteer/database/test-support/migrations";
import { seedPersonalFixture } from "@opensteer/database/test-support/personal";
import { loadReleasedHome } from "@opensteer/database/test-support/released-home";
import { createId } from "@opensteer/core";
import { createIntegrationId } from "@opensteer/integration-core/ids";
import { sql, type Kysely } from "kysely";
import { afterAll, beforeAll, expect, it } from "vitest";
import { parseHostConfig } from "@opensteer/config";
import { loadOrCreateHostInstance } from "../identity/host-instance.js";
import { pluginAccessView } from "../access/plugin-access-view.js";
import { builtPluginEngine, freePort } from "./machine-access-protocol.test-support.js";
import { createHostRuntime } from "./runtime.js";

type Choice = readonly [
  rule: "allow" | "ask" | "refuse" | null,
  access: "read" | "read-write",
  tools: string[] | null,
];
const all = {
  refuse: ["refuse", "read-write", null],
  allow: ["allow", "read-write", null],
} as const;

/** A Home as main left it: a Mac and an iPhone with a choice on each thing, and one of each agent. */
async function oldHome(db: Kysely<DatabaseSchema>) {
  const { userId, runnerId, environmentId } = await seedPersonalFixture(db, "/tmp/damaged-home");
  await sql`update devices set platform='macos' where id=${runnerId}`.execute(db);
  const phone = createId("device");
  await seedDevice(db, { id: phone, ownerUserId: userId, name: "Phone", kind: "phone" });
  const thing = async (
    deviceId: string,
    definitionId: string,
    [rule, access, tools]: Choice,
    app?: { bundleId: string; displayName: string },
  ) => {
    const id = createIntegrationId("connection");
    await seedDeviceApproval(db, {
      id,
      deviceId,
      ownerUserId: userId,
      name: definitionId,
      definitionId,
      ...(app ? { app } : {}),
    });
    await sql`update integration_connections set computer_rule=${rule},computer_access=${access},
 computer_tools=${tools}::text[] where id=${id}`.execute(db);
    return id;
  };
  const mac = {
    calendar: await thing(runnerId, "apple-calendar", all.refuse),
    contacts: await thing(runnerId, "apple-contacts", [null, "read", null]),
    reminders: await thing(runnerId, "apple-reminders", ["ask", "read-write", ["list_reminders"]]),
    messages: await thing(runnerId, "apple-messages", all.allow),
    editor: await thing(runnerId, "macos-app", all.refuse, {
      bundleId: "com.example.Editor",
      displayName: "Editor",
    }),
  };
  const iphone = {
    photos: await thing(phone, "iphone-photos", all.refuse),
    location: await thing(phone, "iphone-location", all.allow),
    calendar: await thing(phone, "apple-calendar", ["ask", "read", null]),
    screen: await thing(phone, "iphone-screen", all.refuse),
  };
  const account = (id: string, access: string, tools?: string[]) => ({
    kind: "plugin",
    target: { kind: "device-account", integrationConnectionId: id },
    access,
    ...(tools ? { tools } : {}),
  });
  const agent = async (grant: unknown, revoked = false) => {
    const id = "mcn_" + randomUUID();
    await sql`insert into agent_connections (id,user_id,label,client_name,access_mode,resource,credential,expires_at,revoked_at,"grant")
 values (${id},${userId},'Agent','Agent','auto','https://example.invalid','oauth',now()+interval '1 day',${revoked ? sql`now()` : null},${JSON.stringify(grant)}::jsonb)`.execute(
      db,
    );
    return id;
  };
  const full = await agent({ scope: "everything" });
  const selected = await agent({
    scope: "selected",
    tasks: true,
    files: [runnerId],
    resources: [
      { kind: "device", deviceId: runnerId },
      account(mac.contacts, "read"),
      account(mac.reminders, "read-write", ["list_reminders"]),
      account(iphone.calendar, "read"),
      {
        kind: "computer-app",
        approvalId: mac.editor,
        deviceId: runnerId,
        app: { kind: "mac-app", bundleId: "com.example.Editor", teamId: null },
      },
      {
        kind: "computer-app",
        approvalId: iphone.screen,
        deviceId: phone,
        app: { kind: "phone-screen", definitionId: "iphone-screen" },
      },
    ],
  });
  return {
    userId,
    runnerId,
    environmentId,
    phone,
    thing,
    mac,
    iphone,
    account,
    agent,
    full,
    selected,
  };
}
type OldHome = Awaited<ReturnType<typeof oldHome>>;

const damages: Record<string, (db: Kysely<DatabaseSchema>, home: OldHome) => Promise<Expected>> = {
  nothing: async () => ({}),
  "a chat anyone may speak in": async (db, home) => {
    const connection = createIntegrationId("connection");
    const chatAccount = "cha_" + randomUUID();
    await sql`insert into integration_connections(id,owner_user_id,connection_kind,provider,connection_method,status,display_name,capabilities)
 values(${connection},${home.userId},'channel','slack','bring-your-own','connected','Slack','[]')`.execute(
      db,
    );
    await sql`insert into channel_accounts(id,connection_id,provider,external_account_id,display_name,routing_mode,status,metadata)
 values(${chatAccount},${connection},'slack','T-open','Slack','dedicated','connected','{}')`.execute(
      db,
    );
    const id = "mcn_" + randomUUID();
    const grant = {
      scope: "selected",
      tasks: true,
      resources: [
        home.account(home.mac.contacts, "read"),
        home.account(home.iphone.calendar, "read"),
        home.account(home.iphone.photos, "read-write"),
      ],
      files: [home.runnerId],
    };
    await sql`insert into agent_connections(id,user_id,label,client_name,access_mode,resource,expires_at,"grant",bridge_account_id,bridge_conversation_id,bridge_senders)
 values(${id},${home.userId},'Slack','slack','auto','opensteer:bridge','9999-12-31',${JSON.stringify(grant)}::jsonb,${chatAccount},'C-1','anyone')`.execute(
      db,
    );
    return {
      grants: { [id]: (now) => ({ scope: "selected", tasks: true, resources: [now.contacts] }) },
    };
  },
  "unreadable grants": async (_db, home) => {
    const device = { kind: "device", deviceId: home.runnerId };
    const empty = (tasks: boolean) => () => ({ scope: "selected", tasks, resources: [] });
    return {
      grants: {
        // An unknown kind beside a whole device, on an agent that is still connected.
        [await home.agent({
          scope: "selected",
          tasks: true,
          resources: [device, { kind: "specialist", id: "old" }],
        })]: empty(true),
        [await home.agent({ scope: "selected" }, true)]: empty(false),
        [await home.agent({ scope: "selected", tasks: true, resources: null })]: empty(true),
        [await home.agent({ scope: "selected", tasks: true, resources: { a: 1 } })]: empty(true),
        [await home.agent({ scope: "selected", tasks: true, resources: [null, "x"] })]: empty(true),
        [await home.agent({ scope: "selected", tasks: true, resources: [device], files: "x" })]:
          empty(true),
      },
      // No scope at all: nothing reads it, before or after.
      untouched: [await home.agent({}), await home.agent("old"), await home.agent([])],
    };
  },
  "rows that name only a Runner": async (db, home) => {
    await sql`update integration_connections set runner_id=device_id,device_id=null
 where connection_kind='computer' and device_id=${home.runnerId}`.execute(db);
    return {};
  },
  "removed devices": async (db, home) => {
    const mac = createId("device");
    const runner = createId("runner");
    await seedDevice(db, { id: mac, ownerUserId: home.userId, name: "Old Mac" });
    await sql`insert into runners(id,owner_kind,owner_user_id,name,kind,public_key_pem,public_key_fingerprint,enrollment_token_hash,capabilities,allowed_modules,module_descriptors,connection_generation,revoked_at)
 values(${runner},'user',${home.userId},'Old Mac','local',${runner},${runner},${runner},'[]','[]','{}',1,now())`.execute(
      db,
    );
    await sql`insert into device_drivers(device_id,role,runner_id,detached_at) values (${mac},'self',${runner},now())`.execute(
      db,
    );
    const calendar = await home.thing(mac, "apple-calendar", all.allow);
    const old = createId("device");
    await seedDevice(db, { id: old, ownerUserId: home.userId, name: "Old phone", kind: "phone" });
    const photos = await home.thing(old, "iphone-photos", all.allow);
    await sql`update devices set removed_at=now() where id in (${mac},${old})`.execute(db);
    const id = await home.agent({
      scope: "selected",
      tasks: false,
      resources: [home.account(calendar, "read-write"), home.account(photos, "read-write")],
    });
    return { grants: { [id]: () => ({ scope: "selected", tasks: false, resources: [] }) } };
  },
  "an unknown iPhone feature": async (_db, home) => {
    const health = await home.thing(home.phone, "iphone-health", all.refuse);
    const id = await home.agent({
      scope: "selected",
      tasks: false,
      resources: [home.account(health, "read"), home.account(home.iphone.calendar, "read")],
    });
    return {
      grants: {
        [id]: (now) => ({ scope: "selected", tasks: false, resources: [now.phoneCalendar] }),
      },
    };
  },
  "switches saved twice": async (db, home) => {
    const plugin = async () => {
      const id = "app_" + randomUUID();
      await sql`with version as (insert into plugin_versions(plugin_id,version,pages,created_at)
 values(${id},1,${JSON.stringify({ sha256: "a".repeat(64), sizeBytes: 1 })}::jsonb,now()))
 insert into plugins(id,owner_id,name,source,latest_version,active_version,activation_generation,created_at,updated_at)
 values(${id},${home.userId},'Skills','{"origin":"agent"}',1,1,1,now(),now())`.execute(db);
      return id;
    };
    const save = (id: string, key: string, enabled: boolean) =>
      sql`insert into plugin_owner_settings(owner_user_id,target_key,target,enabled,revision)
 values(${home.userId},${key},${JSON.stringify({ kind: "plugin", pluginId: id })}::jsonb,${enabled},1)`.execute(
        db,
      );
    const [twice, split] = [await plugin(), await plugin()];
    await save(twice, `["plugin","${twice}"]`, false);
    await save(twice, `["plugin", "${twice}"]`, false);
    // On and off for the one plugin: off is the choice that must survive.
    await save(split, `["plugin","${split}"]`, true);
    await save(split, `["plugin", "${split}"]`, false);
    return { refused: [twice, split] };
  },
};
/** Starts the Home on this computer as its app does, which brings it up to date first. */
async function start(url: string, db: Kysely<DatabaseSchema>, environmentId: string) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "damaged-home-")));
  const data = join(directory, "host");
  const { hostInstanceId } = await loadOrCreateHostInstance(data);
  const port = await freePort();
  const origin = `http://127.0.0.1:${port}`;
  await sql`update deployments set active_host_instance_id=${hostInstanceId},canonical_origin=${origin}`.execute(
    db,
  );
  const config = parseHostConfig({
    OPENSTEER_DEPLOYMENT_NAME: "Damaged Home",
    OPENSTEER_MODE: "development",
    OPENSTEER_DEPLOYMENT_KIND: "personal",
    OPENSTEER_DATABASE_URL: url,
    OPENSTEER_AUTH_SECRET: randomUUID().repeat(2),
    OPENSTEER_LOCAL_OWNER_CLAIM_TOKEN: randomUUID().replaceAll("-", "").repeat(2),
    OPENSTEER_LOCAL_PASSWORD_ENABLED: "false",
    OPENSTEER_HOST_DATA_DIR: data,
    OPENSTEER_PORT: String(port),
    OPENSTEER_BIND_ADDRESS: "127.0.0.1",
    OPENSTEER_CANONICAL_ORIGIN: origin,
    OPENSTEER_HOSTING_ENVIRONMENT_ID: environmentId,
    OPENSTEER_AGENT_HOME: directory,
  });
  const remove = () => rm(directory, { recursive: true, force: true });
  try {
    const runtime = await createHostRuntime(config, { pluginEngine: builtPluginEngine });
    const close = async () => {
      try {
        await runtime.close();
      } finally {
        await remove();
      }
    };
    return { runtime, close };
  } catch (error) {
    await remove();
    throw error;
  }
}

interface Now {
  readonly contacts: unknown;
  readonly phoneCalendar: unknown;
}
interface Expected {
  readonly grants?: Record<string, (now: Now) => unknown>;
  readonly untouched?: readonly string[];
  readonly refused?: readonly string[];
}

// The released Home, migrated up to the plugin cutover once; each case damages its own copy.
let released: TestDatabase | undefined;
beforeAll(async () => {
  released = await cloneTestDatabase("host");
  await loadReleasedHome(released.url, "0.1.808");
  const db = ofNoCompany(createDatabase({ connectionString: released.url }));
  try {
    await migrateToLatest(db, beforePluginCutover);
  } finally {
    await db.destroy();
  }
});
afterAll(() => released?.drop());

/** What an old Home may hold and no Home makes now. None of it keeps the person from their Home. */
it.each(Object.keys(damages))("starts an old Home with %s, and loosens nothing", async (damage) => {
  const clone = await cloneTestDatabase("host", { fromSnapshotOf: released! });
  const db = ofNoCompany(createDatabase({ connectionString: clone.url }));
  let host: Awaited<ReturnType<typeof start>> | undefined;
  try {
    // The released fixture holds no rows but its ledger; every real Home has this one.
    await sql`insert into personal_remote_access(singleton_key,generation,mode,route_origin)
 values('personal',0,'off',null) on conflict do nothing`.execute(db);
    const home = await oldHome(db);
    const expected = await damages[damage]!(db, home);
    const before = Object.fromEntries(
      (await db.selectFrom("agentConnections").select(["id", "grant"]).execute()).map((row) => [
        row.id,
        row.grant,
      ]),
    );
    host = await start(clone.url, db, home.environmentId);
    await host.runtime.listen();

    const servers = await db.selectFrom("pluginServers").selectAll().execute();
    const saved = (id: string) => {
      const row = servers.find(({ installationId }) => installationId === id);
      return row && [row.accessRule, row.accessLevel, row.accessTools];
    };
    expect(saved(home.mac.calendar)).toEqual(all.refuse);
    expect(saved(home.mac.contacts)).toEqual([null, "read", null]);
    expect(saved(home.mac.reminders)).toEqual(["ask", "read-write", ["list_reminders"]]);
    expect(saved(home.mac.messages)).toEqual(all.allow);
    const rules = await db
      .selectFrom("deviceRules")
      .select(["deviceId", "thing", "rule", "access", "tools"])
      .execute();
    expect(rules.map((r) => [r.deviceId, r.thing, r.rule, r.access, r.tools]).sort()).toEqual(
      [
        [home.runnerId, "app:macos:com.example.editor", ...all.refuse],
        [home.phone, "photos", ...all.refuse],
        [home.phone, "location", ...all.allow],
        [home.phone, "calendar", "ask", "read", null],
        [home.phone, "screen", ...all.refuse],
      ].sort(),
    );

    const plugin = (id: string, access: string, tools?: string[]) => ({
      kind: "plugin",
      target: {
        kind: "installed",
        pluginId: servers.find((row) => row.installationId === id)!.pluginId,
        deviceId: home.runnerId,
      },
      access,
      ...(tools ? { tools } : {}),
    });
    const now: Now = {
      contacts: plugin(home.mac.contacts, "read"),
      phoneCalendar: {
        kind: "device-thing",
        deviceId: home.phone,
        thing: "calendar",
        access: "read",
      },
    };
    const after = Object.fromEntries(
      (await db.selectFrom("agentConnections").select(["id", "grant"]).execute()).map((row) => [
        row.id,
        row.grant,
      ]),
    );
    expect(after[home.full]).toEqual({ scope: "everything" });
    const held = after[home.selected]!;
    expect(held).toEqual({
      scope: "selected",
      tasks: true,
      files: [home.runnerId],
      resources: expect.arrayContaining([
        { kind: "device", deviceId: home.runnerId },
        now.contacts,
        plugin(home.mac.reminders, "read-write", ["list_reminders"]),
        now.phoneCalendar,
        expect.objectContaining({
          kind: "device-thing",
          deviceId: home.runnerId,
          thing: "app:macos:com.example.editor",
          access: "read-write",
        }),
        {
          kind: "device-thing",
          deviceId: home.phone,
          thing: "screen",
          access: "read-write",
        },
      ]),
    });
    expect(held.scope === "selected" && held.resources).toHaveLength(6);
    for (const [id, want] of Object.entries(expected.grants ?? {}))
      expect(after[id], JSON.stringify(before[id])).toEqual(want(now));
    for (const id of expected.untouched ?? []) expect(after[id]).toEqual(before[id]);
    for (const pluginId of expected.refused ?? [])
      expect(
        await db
          .selectFrom("pluginAgentSettings")
          .select("decision")
          .where("pluginId", "=", pluginId as never)
          .execute(),
      ).toEqual([{ decision: "refuse" }]);

    // The person's rules, and each agent's own cut of them, are read without an error.
    for (const grant of [null, ...Object.values(after)])
      if (!grant || (typeof grant === "object" && "scope" in grant))
        expect((await pluginAccessView(db, home.userId, grant)).length).toBeGreaterThanOrEqual(
          grant ? 0 : 4,
        );
  } finally {
    await host?.close();
    await db.destroy();
    await clone.drop();
  }
});
