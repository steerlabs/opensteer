import { ofNoCompany } from "./company.test-support.js";
import { admitCommand, connectionGrantsAsHeld, grantedInstallation } from "./resource-access.js";
import { decideInstallation, installationOnDevice } from "./plugin-rule-store.js";
import { stillReaches, storedProposal } from "./command-proposal-reach.js";
import { commandAdmission } from "./administration-command.js";
import { setAccessRule } from "./access-rule-store.js";
import type { AccessChange } from "@opensteer/protocol";
import { AgentConnectionStore } from "./agent-connection-store.js";
import { beforePluginCutover, seedDeviceApproval } from "./migration-replay.test-support.js";
import { createId, agentGrantAccess, AgentConnectionIdSchema } from "@opensteer/core";
import { seedDevice } from "./device-approvals.test-support.js";
import { emptyPublicSchema, loadReleasedHome } from "./released-home.test-support.js";
import { migrationProvider, migrateToLatest } from "./migrations.js";
import { runStartProofMigrationName } from "./run-start-proof-migration.js";
import { it, expect } from "vitest";
import { sql } from "kysely";
import { createIntegrationId } from "@opensteer/integration-core/ids";
import { localToolFiles, localToolFilesKey } from "@opensteer/integration-core/local-mcp";
import { cloneTestDatabase } from "./test-database.test-support.js";
import { seedPersonalFixture } from "./personal-fixture.test-support.js";
import { randomUUID } from "node:crypto";
import type { Kysely } from "kysely";
import type { DatabaseSchema } from "./schema.js";
import { createDatabase } from "./connection.js";
import { getSelfDeviceId } from "./device-inventory-store.js";
import { type DefaultPluginDocuments } from "./one-plugin-migration.js";
import { commitPersonalMutation } from "./personal-mutation.js";
import { PluginServerStore } from "./plugin-server-store.js";
import { localToolMaterial } from "@opensteer/integration-core/tool-schemas";

function document(id: string): DefaultPluginDocuments["apple-calendar"] {
  const digest = "a".repeat(64);
  return {
    digest,
    package: { name: id },
    permissions: ["contacts"],
    server: {
      kind: "app",
      platforms: ["macos"],
      launch: {
        type: "mac-app",
        name: id,
        bundleId: "com.opensteer.plugin." + id,
        sha256: digest,
        size: 100,
        build: 1,
        url: "https://catalog.opensteer.com/blobs/" + digest + ".zip",
      },
    },
    tools: [
      { name: "list", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } },
      ...(id === "apple-messages"
        ? [
            {
              name: "send_message",
              inputSchema: { type: "object" as const },
              _meta: { [localToolFilesKey]: "send" },
            },
            {
              name: "export_attachments",
              inputSchema: { type: "object" as const },
              annotations: { readOnlyHint: true },
              _meta: { [localToolFilesKey]: "receive" },
            },
          ]
        : []),
    ],
  };
}
const docs = {
  "apple-calendar": document("apple-calendar"),
  "apple-contacts": document("apple-contacts"),
  "apple-messages": document("apple-messages"),
  "apple-reminders": document("apple-reminders"),
};
/** The schema of the last release, before the Home decided what every app draws (0250 to 0261). */
const lastRelease = {
  async getMigrations() {
    return Object.fromEntries(
      Object.entries(await migrationProvider().getMigrations()).filter(
        ([name]) => name <= runStartProofMigrationName,
      ),
    );
  },
};
it.each(["0046", "0.1.808", "fresh", "the last release's Home, with its data in it"] as const)(
  "moves a Mac, choices and bundled tools after upgrading %s",
  async (release) => {
    const clone = await cloneTestDatabase("host");
    const db = ofNoCompany(createDatabase({ connectionString: clone.url }));
    try {
      if (release === "0046" || release === "0.1.808") await loadReleasedHome(clone.url, release);
      else await sql.raw(emptyPublicSchema()).execute(db);
      // Most start as a Home of the version just before; the last one takes every step at once.
      await migrateToLatest(
        db,
        release.startsWith("the last release") ? lastRelease : beforePluginCutover,
      );
      const f = await seedPersonalFixture(db, "/tmp/one-plugin");
      const deviceId = (await getSelfDeviceId(db, f.runnerId))!;
      await db
        .updateTable("devices")
        .set({ platform: "macos" })
        .where("id", "=", deviceId)
        .execute();
      const other = createId("device"),
        runner = createId("runner");
      await seedDevice(db, { id: other, ownerUserId: f.userId, name: "Second Mac" });
      await sql`insert into runners(id,owner_kind,owner_user_id,name,kind,public_key_pem,public_key_fingerprint,enrollment_token_hash,capabilities,allowed_modules,module_descriptors,connection_generation)
 values(${runner},'user',${f.userId},'Second Mac','local',${runner},${runner},${runner},'[]','[]','{}',1)`.execute(
        db,
      );
      await sql`insert into device_drivers(device_id,role,runner_id) values (${other},'self',${runner})`.execute(
        db,
      );
      const second = createIntegrationId("connection");
      await seedDeviceApproval(db, {
        id: second,
        deviceId: other,
        ownerUserId: f.userId,
        name: "Calendar",
        definitionId: "apple-calendar",
      });
      await sql`update integration_connections set computer_rule=null,computer_tools=array['list'] where id=${second}`.execute(
        db,
      );
      const messages = createIntegrationId("connection"),
        channel = createIntegrationId("connection");
      await seedDeviceApproval(db, {
        id: messages,
        deviceId,
        ownerUserId: f.userId,
        name: "Messages",
        definitionId: "apple-messages",
      });
      await sql`insert into integration_connections(id,owner_user_id,connection_kind,provider,connection_method,status,display_name,capabilities,runner_id,transport_kind,source_connection_id)
 values(${channel},${f.userId},'channel','imessage','computer','connected','Messages','[]',${f.runnerId},'computer',${messages})`.execute(
        db,
      );
      const id = createIntegrationId("connection");
      await seedDeviceApproval(db, {
        id,
        deviceId,
        ownerUserId: f.userId,
        name: "Calendar",
        definitionId: "apple-calendar",
      });
      await seedDeviceApproval(db, {
        id: createIntegrationId("connection"),
        deviceId,
        ownerUserId: f.userId,
        name: "Editor",
        app: { bundleId: "com.example.editor", displayName: "Editor" },
      });
      const revoked = createIntegrationId("connection");
      await seedDeviceApproval(db, {
        id: revoked,
        deviceId,
        ownerUserId: f.userId,
        name: "Old",
        definitionId: "apple-calendar",
        status: "revoked",
      });
      const grant = {
        scope: "selected",
        tasks: false,
        resources: [id, revoked, second].map((integrationConnectionId) => ({
          kind: "plugin",
          target: { kind: "device-account", integrationConnectionId },
          access: integrationConnectionId === second ? "read-write" : "read",
          tools: integrationConnectionId === second ? ["save"] : ["list"],
        })),
      };
      await sql`insert into agent_connections (id,user_id,label,client_name,access_mode,resource,credential,expires_at,"grant")
 values ('mcn_00000000-0000-4000-8000-000000000001',${f.userId},'Agent','Agent','auto','https://example.invalid','oauth',now()+interval '1 day',${JSON.stringify(grant)}::jsonb)`.execute(
        db,
      );
      const skills = "app_" + randomUUID();
      await sql`with version as (insert into plugin_versions(plugin_id,version,pages,created_at)
 values(${skills},1,${JSON.stringify({ sha256: "a".repeat(64), sizeBytes: 1 })}::jsonb,now()))
 insert into plugins(id,owner_id,name,source,latest_version,active_version,activation_generation,created_at,updated_at)
 values(${skills},${f.userId},'Skills','{"origin":"agent"}',1,1,1,now(),now())`.execute(db);
      for (const [target, enabled] of [
        [{ kind: "plugin", pluginId: skills }, false],
        [{ kind: "skill", fullName: "notes" }, false],
      ] as const)
        await sql`insert into plugin_owner_settings(owner_user_id,target_key,target,enabled,revision)
 values(${f.userId},${JSON.stringify(Object.values(target))},${JSON.stringify(target)}::jsonb,${enabled},1)`.execute(
          db,
        );
      await migrateToLatest(db, migrationProvider({ defaultPlugins: docs }));
      // A plugin's own switch becomes its rule. A skill in Agent home keeps its switch.
      expect(
        await db
          .selectFrom("pluginAgentSettings")
          .select("decision")
          .where("pluginId", "=", skills)
          .execute(),
      ).toEqual([{ decision: "refuse" }]);
      expect(await db.selectFrom("pluginOwnerSettings").select("target").execute()).toEqual([
        { target: { kind: "skill", fullName: "notes" } },
      ]);
      expect(await db.selectFrom("deviceRules").selectAll().execute()).toMatchObject([
        { thing: "app:macos:com.example.editor", rule: "allow" },
      ]);
      const servers = await db.selectFrom("pluginServers").selectAll().execute();
      expect(servers).toHaveLength(8);
      expect(
        await db
          .selectFrom("channelConnections")
          .select(["pluginInstallationId", "status"])
          .where("id", "=", channel)
          .executeTakeFirst(),
      ).toEqual({ pluginInstallationId: messages, status: "connected" });
      expect(servers.find((r) => r.installationId === second)).toMatchObject({
        accessRule: null,
        accessTools: ["list"],
      });
      const versions = await db
        .selectFrom("pluginVersions")
        .select("server")
        .where("server", "is not", null)
        .execute();
      expect(versions).toHaveLength(4);
      expect(versions.map(({ server }) => server?.kind === "app" && server.tools)).toEqual(
        expect.arrayContaining([docs["apple-messages"].tools, docs["apple-calendar"].tools]),
      );
      const held = await db
        .selectFrom("agentConnections")
        .select("grant")
        .executeTakeFirstOrThrow();
      const pluginId = servers.find((r) => r.installationId === id)!.pluginId;
      expect(held.grant.scope === "selected" && held.grant.resources).toHaveLength(2);
      for (const [mac, expected] of [
        [deviceId, ["read", null]],
        [other, [null, "read-write"]],
      ] as const) {
        const target = {
          kind: "plugin" as const,
          target: { kind: "installed" as const, pluginId, deviceId: mac },
        };
        expect(
          ["list", "save"].map((name) =>
            agentGrantAccess(held.grant, target, { name, readOnly: name === "list" }),
          ),
        ).toEqual(expected);
      }
      expect(servers.find((row) => row.installationId === id)).toMatchObject({
        accessLevel: "read-write",
        accessRule: "allow",
      });
      if (release === "fresh" && held.grant.scope === "selected") {
        const [mixed] = await connectionGrantsAsHeld(db, f.userId, [
          {
            ...held.grant,
            resources: [
              ...held.grant.resources,
              { kind: "device", deviceId },
              { kind: "device", deviceId: other },
            ],
          },
        ]);
        expect(grantedInstallation(mixed, id, { name: "save", readOnly: false })).toBeNull();
        expect(grantedInstallation(mixed, second, { name: "list", readOnly: true })).toBeNull();

        let face: string | undefined;
        const save = (change: AccessChange) => {
          face = undefined;
          const idempotencyKey = randomUUID();
          return setAccessRule(
            db,
            { type: "access.set", idempotencyKey, change },
            {
              ownerUserId: f.userId,
              identity: {
                type: "access.set",
                idempotencyKey,
                requestedBy: f.userId,
                authoritySource: { kind: "person" },
                request: { change },
                face: async (_, stored) => {
                  face = stored.face;
                },
              },
            },
          );
        };
        const calendar = { kind: "plugin", pluginId } as const;
        const row = (installationId: string) =>
          db
            .selectFrom("pluginServers")
            .selectAll()
            .where("installationId", "=", installationId)
            .executeTakeFirstOrThrow();
        const every = { ...calendar, source: { kind: "plugin" } } as const;
        const own = { ...calendar, source: { kind: "device", deviceId: other } } as const;
        const first = { ...calendar, source: { kind: "device", deviceId } } as const;
        const device = { kind: "device", deviceId: other } as const;
        await save({ kind: "device", deviceId, access: "allow" });
        await save({ ...device, access: "ask" });
        await save({ ...every, rule: "ask" });
        expect((await row(id)).accessRule).toBeNull();
        expect((await row(second)).accessTools).toEqual(["list"]);

        // Repeating the plugin decision must still replace an exception and advance the revision.
        const exception = await save({ ...own, rule: "allow" });
        const repeated = await save({ ...every, rule: "ask" });
        expect(face).toBe("narrow");
        expect(repeated.plugin?.narrowed).toBe(true);
        expect(Number(repeated.result.revision)).toBe(Number(exception.result.revision) + 1);
        expect((await row(second)).accessRule).toBeNull();
        expect((await save({ ...every, rule: "ask" })).result.revision).toBe(
          repeated.result.revision,
        );

        // Only the Ask Mac needs an explicit Allow. A later one-computer edit still wins.
        await save({ ...every, rule: "allow" });
        expect((await row(id)).accessRule).toBeNull();
        expect(await row(second)).toMatchObject({ accessRule: "allow", accessTools: ["list"] });
        const { connection } = await new AgentConnectionStore(db).createToken({
          userId: f.userId,
          connectionId: "mcn_" + randomUUID(),
          label: "Agent 2",
          accessMode: "full-access",
          grant: { scope: "everything" },
          tokenHash: randomUUID(),
        });
        const agent = {
          kind: "connection" as const,
          agentConnectionId: AgentConnectionIdSchema.parse(connection.id),
        };
        // The plugin already says Allow. An unapproved agent still cannot remove
        // one computer's refusal, and a rejected write must leave that refusal intact.
        await save({ ...own, rule: "refuse" });
        const command = {
          type: "access.set",
          idempotencyKey: randomUUID(),
          change: { ...every, rule: "allow" },
        } as const;
        await expect(
          setAccessRule(db, command, {
            ownerUserId: f.userId,
            identity: {
              type: command.type,
              idempotencyKey: command.idempotencyKey,
              requestedBy: f.userId,
              authoritySource: { kind: "mcp", callerKey: "connection:" + connection.id },
              request: { change: command.change },
              ...commandAdmission({ ownerUserId: f.userId, subject: agent, command }),
            },
          }),
        ).rejects.toMatchObject({ code: "forbidden", reason: "authority-changed" });
        expect((await row(second)).accessRule).toBe("refuse");
        await save(command.change);
        expect(face).toBe("approve");
        expect((await row(second)).accessRule).toBe("allow");
        for (const command of [
          { type: "plugins.remove" as const, pluginId, idempotencyKey: randomUUID() },
          {
            type: "plugins.server.uninstall" as const,
            pluginId,
            deviceId: other,
            idempotencyKey: randomUUID(),
          },
        ]) {
          expect(
            (await admitCommand(db, { ownerUserId: f.userId, subject: agent, command })).answer,
          ).toBe("ask");
          expect(
            (
              await admitCommand(db, {
                ownerUserId: f.userId,
                subject: { kind: "person" },
                command,
              })
            ).answer,
          ).toBe("now");
        }
        const read = { kind: "readOnly" } as const;
        await save({ ...every, tools: read });
        expect(face).toBe("approve");
        expect(await row(second)).toMatchObject({
          accessRule: "allow",
          accessLevel: null,
          accessTools: null,
        });
        await save({ ...own, rule: "allow", tools: { kind: "selected", names: [] } });
        await save({ ...own, tools: { kind: "selected", names: ["list"] } });
        expect(face).toBe("approve");
        const installed = await installationOnDevice(db, pluginId, other).executeTakeFirstOrThrow();
        for (const readOnly of [true, false]) {
          const result = decideInstallation({ decision: "allow", tools: read }, installed, {
            given: { kind: "all" },
            tool: { name: "list", readOnly },
          });
          expect(result.answer).toBe(readOnly ? "allow" : "refuse");
        }
        await save({ ...own, rule: "refuse" });
        expect(face).toBe("narrow");
        // A stricter device can hide a saved refusal. Replacing it still needs approval.
        await save({ ...device, access: "none" });
        await save({ ...every, rule: "ask" });
        expect(face).toBe("approve");
        const off = await installationOnDevice(db, pluginId, other).executeTakeFirstOrThrow();
        expect(off.accessPolicy?.use).toBe(false);
        expect(off.accessRule).toBeNull();
        expect(
          decideInstallation({ decision: "ask", tools: read }, off, { given: { kind: "all" } })
            .answer,
        ).toBe("refuse");
        await save({ ...every, tools: read });
        expect(face).toBe("approve");
        expect((await row(second)).accessTools).toBeNull();
        await save({ ...device, access: "ask" });
        await save({ ...every, rule: "refuse" });
        await save({ ...own, rule: "refuse" });
        await save({ ...own, rule: null, tools: { kind: "selected", names: ["list"] } });
        expect(face).toBe("approve");
        await save({ ...every, rule: "allow" });
        await save({ ...first, rule: "refuse" });
        await save({ ...every, rule: null });
        for (const installation of [id, second])
          expect(await row(installation)).toMatchObject({
            accessRule: null,
            accessLevel: null,
            accessTools: null,
          });
        await save({ ...first, rule: "refuse" });
        await save({ ...own, rule: "allow", tools: read });
        await save({ ...device, access: "ask", reset: true });
        expect(await row(second)).toMatchObject({
          accessRule: null,
          accessLevel: null,
          accessTools: null,
        });
        expect((await row(id)).accessRule).toBe("refuse");
      }
      const tools = await db
        .selectFrom("pluginServerTools")
        .select(["installationId", "name", "annotations"])
        .execute();
      expect(tools).toHaveLength(12);
      // A tool that moves files still says so, so a migrated Messages sends and exports them.
      const files = tools
        .filter(({ installationId }) => installationId === messages)
        .map(({ name, annotations }) => [name, localToolFiles(annotations)]);
      expect(Object.fromEntries(files)).toEqual({
        list: undefined,
        send_message: "send",
        export_attachments: "receive",
      });
      for (const table of ["integration_connections", "computer_app_setup_requests"])
        expect((await sql`select to_regclass(${table}) as old`.execute(db)).rows).toEqual([
          { old: null },
        ]);
      await db
        .updateTable("devices")
        .set({ removedAt: new Date() })
        .where("id", "=", deviceId)
        .execute();
      expect(
        (await db.selectFrom("pluginServers").selectAll().execute()).every(
          (row) => row.retired === (row.computerId === f.runnerId),
        ),
      ).toBe(true);
      expect(
        await db
          .selectFrom("pluginServers")
          .selectAll()
          .where("installationId", "=", id)
          .executeTakeFirst(),
      ).toMatchObject({
        accessRule: null,
        accessLevel: null,
        accessTools: null,
      });
    } finally {
      await db.destroy();
      await clone.drop();
    }
  },
);

it.each([
  ["Don't allow", ["refuse", "read-write", null], ["refuse", null, null]],
  ["read-only", [null, "read", null], [null, "read", null]],
  ["Ask first with named tools", ["ask", "read-write", ["list"]], ["ask", "read-write", ["list"]]],
  ["Allow", ["allow", "read-write", null], [null, null, null]],
] as const)(
  "gives a Mac that never had Calendar, and one it is added to later, the migrated choice: %s",
  async (_name, before, after) => {
    const clone = await cloneTestDatabase("host");
    const db = ofNoCompany(createDatabase({ connectionString: clone.url }));
    try {
      await sql.raw(emptyPublicSchema()).execute(db);
      await migrateToLatest(db, beforePluginCutover);
      const { userId, runnerId } = await seedPersonalFixture(db, "/tmp/further-mac");
      const deviceId = (await getSelfDeviceId(db, runnerId))!;
      await db
        .updateTable("devices")
        .set({ platform: "macos" })
        .where("id", "=", deviceId)
        .execute();
      const addMac = async (name: string) => {
        const id = createId("device");
        const runner = createId("runner");
        await seedDevice(db, { id, ownerUserId: userId, name });
        await sql`insert into runners(id,owner_kind,owner_user_id,name,kind,public_key_pem,public_key_fingerprint,enrollment_token_hash,capabilities,allowed_modules,module_descriptors,connection_generation)
 values(${runner},'user',${userId},${name},'local',${runner},${runner},${runner},'[]','[]','{}',1)`.execute(
          db,
        );
        await sql`insert into device_drivers(device_id,role,runner_id) values (${id},'self',${runner})`.execute(
          db,
        );
        return runner;
      };
      const second = await addMac("Second Mac");
      // Neither an iPhone nor a Mac without a self driver lends its choice to the second Mac.
      for (const kind of ["phone", "computer"] as const) {
        const other = createId("device");
        const connection = createIntegrationId("connection");
        await seedDevice(db, { id: other, ownerUserId: userId, kind, name: kind });
        await seedDeviceApproval(db, {
          id: connection,
          deviceId: other,
          ownerUserId: userId,
          name: "Calendar",
          definitionId: "apple-calendar",
        });
        await sql`update integration_connections set computer_rule='refuse',computer_tools=array['save'] where id=${connection}`.execute(
          db,
        );
      }
      const id = createIntegrationId("connection");
      await seedDeviceApproval(db, {
        id,
        deviceId,
        ownerUserId: userId,
        name: "Calendar",
        definitionId: "apple-calendar",
      });
      await sql`update integration_connections set computer_rule=${before[0]},computer_access=${before[1]},computer_tools=${before[2]}::text[] where id=${id}`.execute(
        db,
      );
      await migrateToLatest(db, migrationProvider({ defaultPlugins: docs }));
      const { pluginId } = await db
        .selectFrom("pluginServers")
        .select("pluginId")
        .where("installationId", "=", id)
        .executeTakeFirstOrThrow();
      const saved = async (computerId: string) => {
        const row = await db
          .selectFrom("pluginServers")
          .selectAll()
          .where("pluginId", "=", pluginId)
          .where("computerId", "=", computerId as never)
          .executeTakeFirstOrThrow();
        expect(row.retired).toBe(false);
        return [row.accessRule, row.accessLevel, row.accessTools];
      };
      expect(await saved(runnerId)).toEqual(before);
      expect(await saved(second)).toEqual(after);

      const third = await addMac("Third Mac");
      const servers = new PluginServerStore(db);
      const { permissions, server, tools } = docs["apple-calendar"];
      const descriptor = { ...server, permissions, tools };
      const installationId = createIntegrationId("server");
      const place = { ownerId: userId, pluginId, installationId, version: 1 };
      const { generation } = await servers.stage({ ...place, computerId: third, descriptor });
      await commitPersonalMutation(db, (tx) =>
        servers.commitPlacement(tx, {
          ...place,
          stagedServer: {
            installationId,
            computerId: third,
            generation,
            tools: localToolMaterial(descriptor.tools),
          },
        }),
      );
      expect(await saved(third)).toEqual(after);
    } finally {
      await db.destroy();
      await clone.drop();
    }
  },
);

it("keeps the choices, and an agent's exception, of a row that names only its Runner", async () => {
  const clone = await cloneTestDatabase("host");
  const db = ofNoCompany(createDatabase({ connectionString: clone.url }));
  try {
    await sql.raw(emptyPublicSchema()).execute(db);
    await migrateToLatest(db, beforePluginCutover);
    const { userId, runnerId } = await seedPersonalFixture(db, "/tmp/runner-rows");
    const deviceId = (await getSelfDeviceId(db, runnerId))!;
    // A device made from its Runner has the Runner's ID, which is what such a row relies on.
    expect(String(deviceId)).toBe(runnerId);
    await db.updateTable("devices").set({ platform: "macos" }).where("id", "=", deviceId).execute();
    const seed = async (
      definitionId: string,
      [rule, access, tools]: readonly [string | null, string, string[] | null],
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
      await sql`update integration_connections set device_id=null,runner_id=${runnerId},
 computer_rule=${rule},computer_access=${access},computer_tools=${tools}::text[] where id=${id}`.execute(
        db,
      );
      return id;
    };
    const refused = await seed("apple-calendar", ["refuse", "read-write", null]);
    const readOnly = await seed("apple-contacts", [null, "read", null]);
    const named = await seed("apple-reminders", ["ask", "read-write", ["list"]]);
    const messages = await seed("apple-messages", ["allow", "read-write", null]);
    await seed("macos-app", ["refuse", "read-write", null], {
      bundleId: "com.example.editor",
      displayName: "Editor",
    });
    const channel = createIntegrationId("connection");
    await sql`insert into integration_connections(id,owner_user_id,connection_kind,provider,connection_method,status,display_name,capabilities,runner_id,transport_kind,source_connection_id)
 values(${channel},${userId},'channel','imessage','computer','connected','Messages','[]',${runnerId},'computer',${messages})`.execute(
      db,
    );
    const grant = {
      scope: "selected",
      tasks: false,
      resources: [{ kind: "device", deviceId }, deviceAccount(readOnly, "read")],
    };
    await sql`insert into agent_connections (id,user_id,label,client_name,access_mode,resource,credential,expires_at,"grant")
 values (${"mcn_" + randomUUID()},${userId},'Agent','Agent','auto','https://example.invalid','oauth',now()+interval '1 day',${JSON.stringify(grant)}::jsonb)`.execute(
      db,
    );
    await migrateToLatest(db, migrationProvider({ defaultPlugins: docs }));
    const rows = await db.selectFrom("pluginServers").selectAll().execute();
    const saved = (id: string) => {
      const row = rows.find(({ installationId }) => installationId === id);
      return row && [row.accessRule, row.accessLevel, row.accessTools];
    };
    expect(saved(refused)).toEqual(["refuse", "read-write", null]);
    expect(saved(readOnly)).toEqual([null, "read", null]);
    expect(saved(named)).toEqual(["ask", "read-write", ["list"]]);
    expect(await db.selectFrom("deviceRules").select(["thing", "rule"]).execute()).toEqual([
      { thing: "app:macos:com.example.editor", rule: "refuse" },
    ]);
    expect(
      await db
        .selectFrom("channelConnections")
        .select(["pluginInstallationId", "status"])
        .where("id", "=", channel)
        .executeTakeFirst(),
    ).toEqual({ pluginInstallationId: messages, status: "connected" });
    const held = await db.selectFrom("agentConnections").select("grant").executeTakeFirstOrThrow();
    const contacts = rows.find(({ installationId }) => installationId === readOnly)!.pluginId;
    const target = { kind: "installed" as const, pluginId: contacts, deviceId };
    expect(agentGrantAccess(held.grant, { kind: "plugin", target })).toBe("read");
  } finally {
    await db.destroy();
    await clone.drop();
  }
});

it("leaves a chat anyone may speak in only its tasks and plugins", async () => {
  const clone = await cloneTestDatabase("host");
  const db = ofNoCompany(createDatabase({ connectionString: clone.url }));
  try {
    await sql.raw(emptyPublicSchema()).execute(db);
    await migrateToLatest(db, beforePluginCutover);
    const { userId, runnerId } = await seedPersonalFixture(db, "/tmp/open-chat");
    const deviceId = (await getSelfDeviceId(db, runnerId))!;
    await db.updateTable("devices").set({ platform: "macos" }).where("id", "=", deviceId).execute();
    const calendar = createIntegrationId("connection");
    await seedDeviceApproval(db, {
      id: calendar,
      deviceId,
      ownerUserId: userId,
      name: "Calendar",
      definitionId: "apple-calendar",
    });
    const phoneId = createId("device");
    await seedDevice(db, { id: phoneId, ownerUserId: userId, name: "Phone", kind: "phone" });
    const [phoneCalendar, retired] = [
      createIntegrationId("connection"),
      createIntegrationId("connection"),
    ];
    for (const [id, definitionId] of [
      [phoneCalendar, "apple-calendar"],
      // What a phone no longer offers is dropped, and never keeps the Home from starting.
      [retired, "iphone-health"],
    ] as const)
      await seedDeviceApproval(db, {
        id,
        deviceId: phoneId,
        ownerUserId: userId,
        name: "Phone",
        definitionId,
      });
    const account = await seedChatAccount(db, userId);
    const chat = async (senders: "anyone" | "owner") => {
      const id = "mcn_" + randomUUID();
      const grant = {
        scope: "selected",
        tasks: true,
        resources: [
          deviceAccount(calendar, "read"),
          deviceAccount(phoneCalendar, "read"),
          deviceAccount(retired, "read"),
        ],
        files: [deviceId],
      };
      await sql`insert into agent_connections(id,user_id,label,client_name,access_mode,resource,expires_at,"grant",bridge_account_id,bridge_conversation_id,bridge_senders)
 values(${id},${userId},'Slack','slack','auto','opensteer:bridge','9999-12-31',${JSON.stringify(grant)}::jsonb,${account},${"C-" + senders},${senders})`.execute(
        db,
      );
      return id;
    };
    const anyone = await chat("anyone");
    const owner = await chat("owner");
    await migrateToLatest(db, migrationProvider({ defaultPlugins: docs }));
    const { pluginId } = await db
      .selectFrom("pluginServers")
      .select("pluginId")
      .where("installationId", "=", calendar)
      .executeTakeFirstOrThrow();
    const grants = await db.selectFrom("agentConnections").select(["id", "grant"]).execute();
    const kept = {
      scope: "selected",
      tasks: true,
      resources: [
        { kind: "plugin", target: { kind: "installed", pluginId, deviceId }, access: "read" },
      ],
    };
    expect(Object.fromEntries(grants.map(({ id, grant }) => [id, grant]))).toEqual({
      [anyone]: kept,
      [owner]: {
        ...kept,
        resources: expect.arrayContaining([
          ...kept.resources,
          { kind: "device-thing", deviceId: phoneId, thing: "calendar", access: "read" },
        ]),
        files: [deviceId],
      },
    });
    expect(await db.selectFrom("deviceRules").select(["deviceId", "thing"]).execute()).toEqual([
      { deviceId: phoneId, thing: "calendar" },
    ]);
  } finally {
    await db.destroy();
    await clone.drop();
  }
});

it("starts a Home that holds a grant it cannot read, a switch twice and an old credential record", async () => {
  const clone = await cloneTestDatabase("host");
  const db = ofNoCompany(createDatabase({ connectionString: clone.url }));
  try {
    await sql.raw(emptyPublicSchema()).execute(db);
    await migrateToLatest(db, beforePluginCutover);
    const { userId, runnerId } = await seedPersonalFixture(db, "/tmp/old-states");
    const deviceId = (await getSelfDeviceId(db, runnerId))!;
    await db.updateTable("devices").set({ platform: "macos" }).where("id", "=", deviceId).execute();
    const agent = async (grant: object, revoked = false) => {
      const id = "mcn_" + randomUUID();
      await sql`insert into agent_connections (id,user_id,label,client_name,access_mode,resource,credential,expires_at,revoked_at,"grant")
 values (${id},${userId},'Agent','Agent','auto','https://example.invalid','oauth',now()+interval '1 day',${revoked ? sql`now()` : null},${JSON.stringify(grant)}::jsonb)`.execute(
        db,
      );
      return id;
    };
    const device = { kind: "device", deviceId };
    const readable = await agent({ scope: "selected", tasks: true, resources: [device] });
    // An unknown kind beside a whole device: dropping it alone could give more than was meant.
    const unknown = await agent(
      { scope: "selected", tasks: true, resources: [device, { kind: "specialist", id: "old" }] },
      true,
    );
    const shapeless = await agent({ scope: "selected" }, true);
    const broken = await agent({ scope: "selected", tasks: true, resources: [device, null] });

    const skills = "app_" + randomUUID();
    await sql`with version as (insert into plugin_versions(plugin_id,version,pages,created_at)
 values(${skills},1,${JSON.stringify({ sha256: "a".repeat(64), sizeBytes: 1 })}::jsonb,now()))
 insert into plugins(id,owner_id,name,source,latest_version,active_version,activation_generation,created_at,updated_at)
 values(${skills},${userId},'Skills','{"origin":"agent"}',1,1,1,now(),now())`.execute(db);
    // A retired copy on a computer whose self driver is already gone.
    const gone = createId("runner");
    await sql`insert into runners(id,owner_kind,owner_user_id,name,kind,public_key_pem,public_key_fingerprint,enrollment_token_hash,capabilities,allowed_modules,module_descriptors,connection_generation)
 values(${gone},'user',${userId},'Gone','local',${gone},${gone},${gone},'[]','[]','{}',1)`.execute(
      db,
    );
    await sql`insert into plugin_servers(plugin_id,installation_id,computer_id,version,retired,desired_state,generation,generation_floor,access_rule,access_level,access_tools,updated_at)
 values(${skills},${skills},${gone},1,true,'stopped',4,5,'refuse','read',array['list'],now())`.execute(
      db,
    );
    for (const key of [`["plugin","${skills}"]`, `["plugin", "${skills}"]`])
      await sql`insert into plugin_owner_settings(owner_user_id,target_key,target,enabled,revision)
 values(${userId},${key},${JSON.stringify({ kind: "plugin", pluginId: skills })}::jsonb,false,1)`.execute(
        db,
      );

    const calendar = createIntegrationId("connection");
    await seedDeviceApproval(db, {
      id: calendar,
      deviceId,
      ownerUserId: userId,
      name: "Calendar",
      definitionId: "apple-calendar",
    });
    const credential = createId("credential");
    await sql`insert into credentials(id,owner_id,name,provider,encrypted_payload,encryption_key_version,metadata)
 values(${credential},${userId},'Old','fixture',${Buffer.from("sealed")},1,'{}')`.execute(db);
    await sql`insert into credential_access_audit(id,actor_id,credential_id,connection_id,purpose)
 values('old',${userId},${credential},${calendar},'channel-transport')`.execute(db);

    await migrateToLatest(db, migrationProvider({ defaultPlugins: docs }));
    expect(
      await db
        .selectFrom("pluginServers")
        .selectAll()
        .where("installationId", "=", skills)
        .executeTakeFirst(),
    ).toMatchObject({
      retired: true,
      accessRule: null,
      accessLevel: null,
      accessTools: null,
    });
    const grants = await db.selectFrom("agentConnections").select(["id", "grant"]).execute();
    expect(Object.fromEntries(grants.map(({ id, grant }) => [id, grant]))).toEqual({
      [readable]: { scope: "selected", tasks: true, resources: [device] },
      [unknown]: { scope: "selected", tasks: true, resources: [] },
      [shapeless]: { scope: "selected", tasks: false, resources: [] },
      [broken]: { scope: "selected", tasks: true, resources: [] },
    });
    expect(
      await db
        .selectFrom("pluginAgentSettings")
        .select("decision")
        .where("pluginId", "=", skills)
        .execute(),
    ).toEqual([{ decision: "refuse" }]);
    expect(
      await db
        .selectFrom("pluginServers")
        .select("accessRule")
        .where("installationId", "=", calendar)
        .execute(),
    ).toEqual([{ accessRule: "allow" }]);
  } finally {
    await db.destroy();
    await clone.drop();
  }
});

it("marks a waiting question that a call opened, and ends one about a plugin that is another now", async () => {
  const clone = await cloneTestDatabase("host");
  const db = ofNoCompany(createDatabase({ connectionString: clone.url }));
  try {
    await sql.raw(emptyPublicSchema()).execute(db);
    await migrateToLatest(db, beforePluginCutover);
    const { userId, runnerId, environmentId } = await seedPersonalFixture(
      db,
      "/tmp/waiting-question",
    );
    const task = createId("thread");
    await sql`insert into harness_instances(id,environment_id,driver_kind,name,config,runtime_revision,state_kind,enabled,is_default,source_id)
 values('waiting',${environmentId},'codex','Codex','{}',1,'ready',true,true,'native')`.execute(db);
    await sql`insert into threads(id,lineage_root_thread_id,purpose,title,icon_source,color,environment_id,
 harness_instance_id,model_selection,created_by,created_by_principal_id,pending_request_count)
 select ${task},${task},'task','Waiting','default','blue',${environmentId},'waiting','{}',${userId},id,4
 from principals where user_id=${userId}`.execute(db);
    const question = async (command: object, agent: string | null = null) => {
      const id = createId("request");
      await sql`insert into requests(id,kind,mode,status,originating_thread_id,originating_connection_id,originating_home_key,call_id,requested_by,required_actor,presentation,payload,command)
 values(${id},'person.question','durable','pending',${agent ? null : task},${agent},${agent ? null : "test:" + id},${id},${userId},'owner','{}','{"kind":"person.question"}',${JSON.stringify(command)}::jsonb)`.execute(
        db,
      );
      if (agent) return id;
      await sql`insert into personal_attention(id,kind,request_id,thread_id,sort_at)
 values(${"request:" + id},'request',${id},${task},now())`.execute(db);
      return id;
    };
    const needed = await question({ type: "access.set", askKey: "1", alsoCovers: [] });
    const proposed = await question({ type: "access.set", askKey: "2" });
    const other = await question({ type: "connection.update", askKey: "3" });
    const contacts = await question({
      type: "access.set",
      askKey: "4",
      command: { change: { kind: "plugin", pluginId: "apple-contacts", rule: "allow" } },
    });
    // Connected agents asked about what came with a Mac and with an iPhone.
    const agent = AgentConnectionIdSchema.parse("mcn_" + randomUUID());
    await sql`insert into agent_connections (id,user_id,label,client_name,access_mode,resource,credential,expires_at,connected_at,"grant")
 values (${agent},${userId},'Agent','Agent','auto','https://example.invalid','oauth',now()+interval '1 day',now(),'{"scope":"everything"}')`.execute(
      db,
    );
    const mac = (await getSelfDeviceId(db, runnerId))!;
    const phone = createId("device");
    await db.updateTable("devices").set({ platform: "macos" }).where("id", "=", mac).execute();
    await seedDevice(db, { id: phone, ownerUserId: userId, name: "iPhone" });
    await db.updateTable("devices").set({ platform: "ios" }).where("id", "=", phone).execute();
    const about = async (deviceId: string) => {
      await seedDeviceApproval(db, {
        id: createIntegrationId("connection"),
        deviceId,
        ownerUserId: userId,
        name: "Calendar",
        definitionId: "apple-calendar",
      });
      const source = { kind: "device", deviceId };
      return question(
        {
          type: "access.set",
          askKey: deviceId,
          command: {
            change: { kind: "plugin", pluginId: "apple-calendar", source, rule: "allow" },
          },
        },
        agent,
      );
    };
    const [onMac, onPhone] = [await about(mac), await about(phone)];
    await migrateToLatest(db, migrationProvider({ defaultPlugins: docs }));
    const { rows } = await sql<{
      id: string;
      marked: boolean | null;
      status: string;
    }>`select id,command->'fromCall' as marked,status from requests`.execute(db);
    expect(
      Object.fromEntries(rows.map(({ id, marked, status }) => [id, [marked, status]])),
    ).toEqual({
      [needed]: [true, "pending"],
      [proposed]: [null, "pending"],
      [other]: [null, "pending"],
      [contacts]: [null, "cancelled"],
      [onMac]: [null, "cancelled"],
      [onPhone]: [null, "cancelled"],
    });
    // The agent still reads its own, which says that it ended.
    for (const id of [onMac, onPhone]) {
      const asked = await db
        .selectFrom("requests")
        .select("command")
        .where("id", "=", id)
        .executeTakeFirstOrThrow();
      const command = storedProposal({ type: "access.set", command: asked.command!.command })!;
      const subject = { kind: "connection" as const, agentConnectionId: agent };
      expect(await stillReaches(db, userId, subject, command), JSON.stringify(command)).toBe(true);
    }
    // The task that waited on it is told, and no longer counts it as waiting.
    const waiting = await sql<{ task: number; home: number; listed: number; told: string[] }>`
 select (select pending_request_count from threads where id=${task}) as task,
 (select pending_request_count from client_sync_state) as home,
 (select count(*)::int from personal_attention where kind='request') as listed,
 array(select request_id from request_continuations where status='waiting') as told`.execute(db);
    expect(waiting.rows).toEqual([{ task: 3, home: 3, listed: 3, told: [contacts] }]);
  } finally {
    await db.destroy();
    await clone.drop();
  }
});

/** One device's data account, as a grant named it before the migration. */
const deviceAccount = (integrationConnectionId: string, access: "read" | "read-write") => ({
  kind: "plugin",
  target: { kind: "device-account", integrationConnectionId },
  access,
});

async function seedChatAccount(db: Kysely<DatabaseSchema>, userId: string) {
  const connection = createIntegrationId("connection");
  const account = "cha_" + randomUUID();
  await sql`insert into integration_connections(id,owner_user_id,connection_kind,provider,connection_method,status,display_name,capabilities)
 values(${connection},${userId},'channel','slack','bring-your-own','connected','Slack','[]')`.execute(
    db,
  );
  await sql`insert into channel_accounts(id,connection_id,provider,external_account_id,display_name,routing_mode,status,metadata)
 values(${account},${connection},'slack','T-open','Slack','dedicated','connected','{}')`.execute(
    db,
  );
  return account;
}

it("records what the catalog had installed, and who wrote the version that runs since", async () => {
  const clone = await cloneTestDatabase("host");
  const db = ofNoCompany(createDatabase({ connectionString: clone.url }));
  try {
    await sql.raw(emptyPublicSchema()).execute(db);
    await migrateToLatest(db, beforePluginCutover);
    const { userId } = await seedPersonalFixture(db, "/tmp/catalog-installs");
    await sql`create schema plugin_engine;
 create table plugin_engine.plugin_engine_apps(id text primary key,copied_from jsonb)`.execute(db);
    const digest = "b".repeat(64);
    const copy = (id: string) => ({
      reference: `https://catalog.example/apps/${id}/${digest}.json`,
      name: id,
      commit: null,
      sha256: digest,
    });
    const install = async (
      id: string,
      source: object,
      active: number,
      /** Who wrote each version, as the Home had it; null where it kept no settings of the plugin. */
      authors: Record<string, string> | null,
      copied: object | null,
    ) => {
      await db.transaction().execute(async (tx) => {
        await sql`insert into plugins(id,owner_id,name,source,latest_version,active_version,activation_generation,created_at,updated_at)
 values(${id},${userId},${id},${JSON.stringify(source)}::jsonb,${active},${active},1,now(),now())`.execute(
          tx,
        );
        await sql`insert into plugin_versions(plugin_id,version,pages,page_source,created_at)
 values(${id},${active},'{"sha256":"a","sizeBytes":1}','pages',now())`.execute(tx);
        if (authors)
          await sql`insert into plugin_agent_settings(owner_user_id,plugin_id,author,version_authors)
 values(${userId},${id},${authors[active] ?? "agent"},${JSON.stringify(authors)}::jsonb)`.execute(
            tx,
          );
      });
      await sql`insert into plugin_engine.plugin_engine_apps values(${id},${copied && JSON.stringify(copied)}::jsonb)`.execute(
        db,
      );
    };
    const catalog = (catalogId?: string) => ({
      origin: "catalog",
      ...(catalogId && { catalogId }),
    });
    await install("mail", catalog("mail"), 1, { 1: "catalog" }, copy("mail"));
    await install("edited", catalog("notes"), 3, { 1: "catalog", 3: "agent" }, copy("notes"));
    await install(
      "replaced",
      catalog("google-calendar"),
      1,
      { 1: "catalog" },
      copy("google-calendar"),
    );
    await install("icloud", catalog("apple-calendar"), 1, { 1: "catalog" }, copy("apple-calendar"));
    // Before the Home kept the catalog's ID, and authors were kept by deployment too.
    await install("early", catalog(), 2, { dpl_early: "catalog", 2: "catalog" }, copy("tasks"));
    await install("wrapper", catalog(), 1, { 1: "catalog" }, null);
    await install("unsigned", catalog("old"), 1, { 1: "agent" }, copy("old"));
    await install("files", { origin: "files" }, 1, { 1: "agent" }, null);
    // What Opensteer shipped was installed as files, as an agent's own is: only the Home's record
    // of its defaults tells them apart.
    const shipped = { shipped: 2, changed: 1, off: 1, back: 1 };
    await install("shipped", { origin: "files" }, 2, { 1: "agent", 2: "agent" }, null);
    await install("changed", { origin: "files" }, 2, { 1: "agent", 2: "agent" }, null);
    await install("off", { origin: "default", key: "off" }, 1, null, null);
    await install("back", { origin: "files" }, 1, { 1: "agent", 2: "agent" }, null);
    await install("made-off", { origin: "files" }, 1, null, null);
    await sql`update personal_settings set default_plugins=${JSON.stringify(
      Object.fromEntries(
        Object.entries(shipped).map(([id, version]) => [id, { pluginId: id, version, digest }]),
      ),
    )}::jsonb where owner_id=${userId}`.execute(db);
    for (const id of ["off", "made-off"])
      await sql`insert into plugin_owner_settings(owner_user_id,target_key,target,enabled,revision)
 values(${userId},${id},${JSON.stringify({ kind: "plugin", pluginId: id })}::jsonb,false,1)`.execute(
        db,
      );
    await migrateToLatest(db);
    const installed = (id: string, version: number) => ({
      origin: "catalog",
      id,
      installed: { version, digest },
    });
    const rows = await db.selectFrom("plugins").select(["id", "source"]).execute();
    expect(Object.fromEntries(rows.map(({ id, source }) => [id, source]))).toEqual({
      mail: installed("mail", 1),
      edited: installed("notes", 1),
      replaced: installed("google-calendar", 1),
      icloud: installed("icloud-calendar", 1),
      early: installed("tasks", 2),
      wrapper: { origin: "agent" },
      unsigned: { origin: "agent" },
      files: { origin: "agent" },
      shipped: installed("shipped", 2),
      changed: installed("changed", 1),
      off: installed("off", 1),
      back: installed("back", 1),
      "made-off": { origin: "agent" },
    });
    const settings = await db
      .selectFrom("pluginAgentSettings")
      .select(["pluginId", "author", "versionAuthors", "decision"])
      .execute();
    const written = Object.fromEntries(
      settings.map(({ pluginId, author, versionAuthors, decision }) => [
        pluginId,
        [author, versionAuthors, decision],
      ]),
    );
    expect(written).toEqual({
      mail: ["catalog", { 1: "catalog" }, "allow"],
      // What an agent changed since stays an agent's.
      edited: ["agent", { 1: "catalog", 3: "agent" }, "allow"],
      replaced: ["catalog", { 1: "catalog" }, "allow"],
      icloud: ["catalog", { 1: "catalog" }, "allow"],
      early: ["catalog", { dpl_early: "catalog", 2: "catalog" }, "allow"],
      // Nobody can tell which entry of the catalog these came from.
      wrapper: ["agent", { 1: "agent" }, "allow"],
      unsigned: ["agent", { 1: "agent" }, "allow"],
      files: ["agent", { 1: "agent" }, "allow"],
      shipped: ["catalog", { 1: "agent", 2: "catalog" }, "allow"],
      changed: ["agent", { 1: "agent", 2: "agent" }, "allow"],
      // Its version before the change was taken back.
      back: ["catalog", { 1: "catalog", 2: "agent" }, "allow"],
      off: ["catalog", { 1: "catalog" }, "refuse"],
      "made-off": ["agent", { 1: "agent" }, "refuse"],
    });
  } finally {
    await db.destroy();
    await clone.drop();
  }
});
