import {
  agentGrantAccess,
  excludedBrowsers,
  agentGrantToolFamilies,
  createId,
  type AgentGrant,
  type AgentGrantTarget,
  type RunnerId,
  type UserId,
} from "@opensteer/core";
import { createBrowserSessionId } from "@opensteer/protocol";
import { createIntegrationId } from "@opensteer/integration-core/ids";
import { sql } from "kysely";
import { expect } from "vitest";
import { AgentConnectionStore } from "./agent-connection-store.js";
import { grantedContent, ungrantedPlaceText } from "./agent-grant-targets.js";
import { getSelfDeviceId } from "./device-inventory-store.js";
import { environmentAgentsOff } from "./device-store.js";
import {
  admitExecution,
  authorizeTarget,
  bindingAgentConnectionId,
  coveredPluginServers,
  intersectHeldGrants,
  assertPluginDelegation,
  deviceSwitchAdmits,
  liveAgentConnection,
  reachesTarget,
} from "./resource-access.js";
import { publishTestPlugin } from "./plugin-publication.test-support.js";
import { lentDeviceThings, shownDeviceThings } from "./device-things.js";
import { seedDevice, seedDeviceApproval } from "./device-approvals.test-support.js";
import {
  describeStore,
  enrollTestRunner,
  type StoreFixture,
} from "./store.integration.test-support.js";

const refused = { code: "forbidden", message: "Task authority is no longer available" };

describeStore("an execution resolves to a known owner, an agent connection, or nothing", (it) => {
  it("never reads an unknown, ended or inconsistent binding, or an ambiguous task, as the person's", async ({
    storeFixture,
  }) => {
    const f = await storeFixture.startRunFixture("known-owner");
    const { database } = storeFixture;
    const connections = new AgentConnectionStore(database);
    const agent = await connections.create({
      userId: f.userId,
      label: "Agent",
      clientName: "Agent",
      accessMode: "full-access",
      resource: "http://localhost/mcp",
      expiresAt: new Date(Date.now() + 60_000),
      grant: { scope: "everything" },
    });
    await connections.connect(agent.id, { accessHash: "known-owner-hash" });
    const admit = (bindingId: string) =>
      admitExecution(database, {
        ownerUserId: f.userId,
        subject: { kind: "binding", bindingId },
      });
    const run = `run:${f.run.id}`;
    const thread = `thread:${f.threadId}`;
    const profile = { kind: "browser-profile", profileId: createId("browserProfile") } as const;

    // The person's own Run, proven by its row: everything they own.
    const native = await admit(run);
    expect(native).toMatchObject({ actor: "native", agentConnection: null });
    expect(authorizeTarget(native, profile)).toBe("read-write");
    expect(await bindingAgentConnectionId(database, run)).toBeNull();

    // The same Run working for an `everything` connection on the person's task.
    await database
      .updateTable("runs")
      .set({ connectionId: agent.id })
      .where("id", "=", f.run.id)
      .execute();
    expect(await admit(run)).toMatchObject({
      actor: "agent",
      agentConnection: { agentConnectionId: agent.id },
    });
    // The task binding cannot tell whose work it means: it is refused, not the person's.
    await expect(admit(thread)).rejects.toMatchObject(refused);

    // A Run with no lineage on a task in a lineage: neither side is assumed.
    await database
      .updateTable("threads")
      .set({ originConnectionId: agent.id })
      .where("id", "=", f.threadId)
      .execute();
    await database
      .updateTable("runs")
      .set({ connectionId: null })
      .where("id", "=", f.run.id)
      .execute();
    await expect(admit(run)).rejects.toMatchObject(refused);
    await expect(bindingAgentConnectionId(database, run)).rejects.toMatchObject(refused);

    // Ended work, and work that never existed, have no authority at all.
    await database
      .updateTable("threads")
      .set({ originConnectionId: null })
      .where("id", "=", f.threadId)
      .execute();
    await database
      .updateTable("runs")
      .set({ status: "completed", completedAt: new Date() })
      .where("id", "=", f.run.id)
      .execute();
    await expect(admit(run)).rejects.toMatchObject(refused);
    for (const unknown of [
      `run:${createId("run")}`,
      `trigger:${createId("triggerOccurrence")}`,
      `watch:${createId("triggerWatchActivation")}`,
      `agent:mcn_${crypto.randomUUID()}:1`,
    ]) {
      await expect(admit(unknown)).rejects.toMatchObject(refused);
      await expect(bindingAgentConnectionId(database, unknown)).rejects.toMatchObject(refused);
    }
    // Nothing resolved is never an owner: a record without a known actor reaches nothing.
    expect(
      authorizeTarget({ actor: "unknown" as never, agentConnection: null }, profile),
    ).toBeNull();
  });

  it("lends no approval on a device someone else owns, though the approval row names the person", async ({
    storeFixture,
  }) => {
    const f = await storeFixture.startRunFixture("device-owner");
    const { database } = storeFixture;
    const deviceId = createId("device");
    await seedDevice(database, { id: deviceId, ownerUserId: f.userId, name: "Studio Mac" });
    const approvalId = await seedDeviceApproval(database, {
      id: crypto.randomUUID(),
      ownerUserId: f.userId,
      deviceId,
      name: "Notes",
      app: { bundleId: "com.apple.notes", displayName: "Notes" },
    });
    const lent = async () =>
      (await lentDeviceThings(database, f.userId, { scope: "everything" })).map(({ id }) => id);
    expect(await lent()).toContain(approvalId);
    // The device now belongs to another person: nothing on it is the person's to lend.
    const other = createId("user");
    await database
      .insertInto("users")
      .values({
        id: other,
        displayName: "Other",
        email: "other-owner@invalid.test",
        emailVerified: true,
      })
      .execute();
    await database
      .updateTable("devices")
      .set({ ownerUserId: other })
      .where("id", "=", deviceId as never)
      .execute();
    expect(await lent()).not.toContain(approvalId);
  });

  it.for(["archived", "engine-sign-in"] as const)(
    "refuses concrete admission and receipt reachability for %s profiles under selected and everything grants",
    async (reason, { storeFixture }) => {
      const f = await storeFixture.startRunFixture("archived-profile-reach");
      const { database } = storeFixture;
      const profile = await database
        .insertInto("browserProfiles")
        .values({
          archivedAt: null,
          id: createId("browserProfile"),
          name: "Work",
          ownerId: f.userId,
          homeRunnerId: f.runnerId,
          purpose: "person",
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      const target = { kind: "browser-profile", profileId: profile.id } as const;
      const connections = new AgentConnectionStore(database);
      const connect = async (grant: AgentGrant) => {
        const created = await connections.create({
          userId: f.userId,
          label: grant.scope,
          clientName: grant.scope,
          accessMode: "full-access",
          resource: "http://localhost/mcp",
          expiresAt: new Date(Date.now() + 60_000),
          grant,
        });
        await connections.connect(created.id, { accessHash: `hash-${created.id}` });
        return created.id;
      };
      const selectedId = await connect({
        scope: "selected",
        tasks: false,
        resources: [target],
      });
      const everythingId = await connect({ scope: "everything" });

      for (const agentConnectionId of [selectedId, everythingId]) {
        const admitted = await admitExecution(database, {
          ownerUserId: f.userId,
          subject: { kind: "connection", agentConnectionId },
          grantTarget: target,
        });
        expect(authorizeTarget(admitted, target)).toBe("read-write");
        expect(await reachesTarget(database, admitted, target)).toBe(true);
      }

      await database
        .updateTable("browserProfiles")
        .set(reason === "archived" ? { archivedAt: new Date() } : { purpose: "engine-sign-in" })
        .where("id", "=", profile.id)
        .execute();

      for (const agentConnectionId of [selectedId, everythingId]) {
        const execution = await admitExecution(database, {
          ownerUserId: f.userId,
          subject: { kind: "connection", agentConnectionId },
        });
        // `authorizeTarget` stays the pure grant-ceiling calculation.
        expect(authorizeTarget(execution, target)).toBe("read-write");
        // Concrete-target admission and receipt reachability both refuse the unavailable profile.
        await expect(
          admitExecution(database, {
            ownerUserId: f.userId,
            subject: { kind: "connection", agentConnectionId },
            grantTarget: target,
          }),
        ).rejects.toMatchObject({ code: "not_found", message: "That item is unavailable." });
        expect(await reachesTarget(database, execution, target)).toBe(false);
      }
    },
  );
});

/** A migrated Runner server retains its transport ID beside the canonical plugin ID. */
async function seedLocalServer(
  database: Parameters<typeof seedDevice>[0],
  runnerId: RunnerId,
  ownerId: UserId,
) {
  const serverId = createIntegrationId("server");
  const pluginId = `app_${crypto.randomUUID()}`;
  await database.transaction().execute(async (tx) => {
    await sql`insert into plugins (id, owner_id, name, source, latest_version, active_version, created_at, updated_at)
      values (${pluginId}, ${ownerId}, 'DNS', '{"origin":"package"}', 1, 1, now(), now())`.execute(
      tx,
    );
    await sql`insert into plugin_versions (plugin_id, version, server, created_at)
      values (${pluginId}, 1, jsonb_build_object(
        'kind', 'launch', 'transportId', ${serverId}::text,
        'launch', '{"type":"stdio","command":"node","args":[],"cwd":"/tmp","env":{},"secrets":[]}'::jsonb
      ), now())`.execute(tx);
    await sql`insert into plugin_servers (installation_id, plugin_id, computer_id, version, desired_state)
      values (${pluginId}, ${pluginId}, ${runnerId}, 1, 'running')`.execute(tx);
  });
  return { pluginId, serverId };
}

describeStore("a grant's covering resources", (it) => {
  async function coveringFixture(storeFixture: StoreFixture) {
    const f = await storeFixture.startRunFixture(`covering-${crypto.randomUUID().slice(0, 8)}`);
    const { database } = storeFixture;
    const mac = (await getSelfDeviceId(database, f.runnerId))!;
    expect(mac).toBeTruthy();
    const otherMac = createId("device");
    const phone = createId("device");
    await seedDevice(database, { id: otherMac, ownerUserId: f.userId, name: "Other Mac" });
    await seedDevice(database, { id: phone, ownerUserId: f.userId, name: "iPhone", kind: "phone" });
    const profile = async (purpose: "person" | "engine-sign-in", archived = false) =>
      (
        await database
          .insertInto("browserProfiles")
          .values({
            archivedAt: archived ? new Date() : null,
            id: createId("browserProfile"),
            name: purpose,
            ownerId: f.userId,
            homeRunnerId: f.runnerId,
            purpose,
          })
          .returning("id")
          .executeTakeFirstOrThrow()
      ).id;
    const approval = async (
      deviceId: string,
      kind: "app" | "data" | "screen",
      name: string = kind,
    ): Promise<string> => {
      const id = `con_${crypto.randomUUID()}`;
      return seedDeviceApproval(database, {
        id,
        ownerUserId: f.userId,
        deviceId,
        name,
        ...(kind === "app"
          ? { app: { bundleId: `com.example.${name}`, displayName: name } }
          : { definitionId: kind === "screen" ? "iphone-screen" : "photos" }),
      });
    };
    const connections = new AgentConnectionStore(database);
    const connect = async (
      resources: readonly unknown[] | "everything",
      accessMode: "approval-required" | "full-access" = "approval-required",
    ) => {
      const created = await connections.create({
        userId: f.userId,
        label: "Covering",
        clientName: "Covering",
        accessMode,
        resource: "http://localhost/mcp",
        expiresAt: new Date(Date.now() + 60_000),
        grant:
          resources === "everything"
            ? { scope: "everything" }
            : ({ scope: "selected", tasks: false, resources } as AgentGrant),
      });
      await connections.connect(created.id, { accessHash: `hash-${created.id}` });
      return created.id;
    };
    const held = async (agentConnectionId: string) =>
      (await liveAgentConnection(database, f.userId, agentConnectionId, { acting: false })).grant;
    const admit = (agentConnectionId: string, grantTarget?: AgentGrantTarget) =>
      admitExecution(database, {
        ownerUserId: f.userId,
        subject: { kind: "connection", agentConnectionId },
        ...(grantTarget ? { grantTarget } : {}),
      });
    return {
      f,
      database,
      mac,
      otherMac,
      phone,
      profile,
      approval,
      connections,
      connect,
      held,
      admit,
    };
  }

  it("keeps explicitly shared browsers under an unrestricted child and combines broad grants", async () => {
    const id = createId("browserProfile"),
      other = createId("browserProfile");
    const target = { kind: "browser-profile", profileId: id } as const;
    const all = (key: string) =>
      ({ scope: "everything", [excludedBrowsers]: new Set([key]) }) as const;
    const named = { scope: "selected", tasks: false, resources: [target] } as const;
    expect.soft(agentGrantAccess(intersectHeldGrants(all(id), named), target)).toBe("read-write");
    expect.soft(agentGrantAccess(intersectHeldGrants(named, all(id)), target)).toBeNull();
    const both = intersectHeldGrants(all(id), all(other));
    for (const profileId of [id, other])
      expect.soft(agentGrantAccess(both, { ...target, profileId })).toBeNull();
  });
  it("keeps a dedicated browser with the maker and explicitly named agents across expiry", async ({
    storeFixture,
  }) => {
    const { f, database, connections, profile, connect, held, admit } =
      await coveringFixture(storeFixture);
    const homeRunnerId = createId("runner");
    await storeFixture.enablePersonalRemoteAccess();
    await enrollTestRunner(storeFixture.store, {
      createdBy: f.userId,
      environmentId: createId("environment"),
      runnerId: homeRunnerId,
      runnerKind: "local",
      name: "Browser Mac",
      tokenSuffix: homeRunnerId,
      allowedModules: ["agents", "browser", "integrations", "messaging", "shell"],
      modules: { browser: { runtimeId: homeRunnerId, wireVersion: 2 } },
    });
    const mac = await storeFixture.store.requireSelfDeviceId(homeRunnerId);
    const profileId = await profile("person");
    const target = { kind: "browser-profile", profileId } as const;
    const device = { kind: "device", deviceId: mac } as const;
    const maker = await connect("everything", "full-access");
    await database
      .updateTable("browserProfiles")
      .set({ homeRunnerId, madeForConnectionId: maker })
      .where("id", "=", profileId)
      .execute();
    const child = async (parent: string, grant: AgentGrant) => {
      const { pluginId } = await publishTestPlugin(database, {
        ownerId: f.userId,
        name: "Helper " + crypto.randomUUID().slice(0, 5),
        originConnectionId: parent,
        publishKey: crypto.randomUUID(),
        pages: { sha256: "a".repeat(64), sizeBytes: 12 },
        pageSource: "pages",
      });
      await connections.bindPlugin({
        userId: f.userId,
        pluginId,
        subject: { kind: "connection", agentConnectionId: parent },
        connection: { grant, accessMode: "full-access" },
        widening: "parent-delegation",
      });
      return (
        await database
          .selectFrom("agentConnections")
          .select("id")
          .where("pluginId", "=", pluginId)
          .where("parentConnectionId", "=", parent)
          .executeTakeFirstOrThrow()
      ).id;
    };
    await admit(maker, target);
    await admit(await child(maker, { scope: "everything" }), target);
    const named = await connect([device, target], "full-access");
    await admit(named, target);
    const sessionId = createBrowserSessionId();
    await sql`insert into browser_sessions (id,tab_group_id,origin,profile_id,placement_key,runner_id,runtime_id,state)
        values(${sessionId},${sessionId},'person',${profileId},'ephemeral',${homeRunnerId},'browser','ready')`.execute(
      database,
    );
    const page = {
      type: "browser-page",
      sessionId,
      tabId: createId("tab"),
      title: "Private",
      url: "https://example.test",
    } as const;
    const broad = await connect("everything", "full-access");
    const whole = await connect([device], "full-access");
    for (const id of [broad, whole]) {
      const token = await connections.authenticate("hash-" + id);
      expect.soft(agentGrantAccess(token!.heldGrant, target)).toBeNull();
      const nested = await child(id, token!.grant!);
      for (const connection of [id, nested]) {
        const grant = await held(connection);
        expect.soft(agentGrantAccess(grant, target)).toBeNull();
        const filter = await grantedContent(database, f.userId, grant, [page]);
        expect.soft(filter(page)).toEqual({ type: "text", text: ungrantedPlaceText });
        await expect
          .soft(admit(connection, target))
          .rejects.toMatchObject({ code: "not_found", message: "That item is unavailable." });
      }
    }
    await database
      .updateTable("agentConnections")
      .set({ stoppedAt: new Date() })
      .where("id", "=", maker)
      .execute();
    expect.soft(agentGrantAccess(await held(broad), target)).toBeNull();
    await database
      .updateTable("agentConnections")
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where("id", "=", maker)
      .execute();
    const later = await connect("everything", "full-access");
    for (const id of [broad, whole, later])
      expect.soft(agentGrantAccess(await held(id), target)).toBeNull();
    await admit(named, target);
    await database
      .updateTable("agentConnections")
      .set({ revokedAt: new Date() })
      .where("id", "=", maker)
      .execute();
    for (const id of [broad, whole, later])
      expect.soft(agentGrantAccess(await held(id), target)).toBeNull();
    const plugin = await child(later, { scope: "everything" });
    expect(agentGrantAccess(await held(plugin), target)).toBeNull();
    await connections.update(f.userId, {
      connectionId: later,
      expectedRevision: 1,
      grant: { scope: "selected", tasks: false, resources: [target] },
    });
    await admit(plugin, target);
    await database
      .updateTable("browserProfiles")
      .set({ archivedAt: new Date() })
      .where("id", "=", profileId)
      .execute();
    const archived = await held(broad);
    expect.soft(agentGrantAccess(archived, target)).toBeNull();
    const filter = await grantedContent(database, f.userId, archived, [page]);
    expect.soft(filter(page)).toEqual({ type: "text", text: ungrantedPlaceText });
  });

  it("carries files, named server tools and account tools through standing, edits and delegation", async ({
    storeFixture,
  }) => {
    const { f, database, mac, otherMac, connections, held, admit } =
      await coveringFixture(storeFixture);
    const server = await seedLocalServer(database, f.runnerId, f.userId);
    const target = { kind: "installed", pluginId: server.pluginId } as const;
    const account = { accountId: "acc_work", access: "read" } as const;
    const row = { kind: "plugin", target, access: "read" } as const;
    const selected = {
      ...row,
      tools: ["list", "post"],
      accounts: [{ ...account, tools: ["list"] }],
    };
    const grant = {
      scope: "selected" as const,
      tasks: false,
      resources: [selected],
      files: [otherMac],
    };
    const created = await connections.create({
      userId: f.userId,
      label: "Named",
      clientName: "Named",
      accessMode: "full-access",
      resource: "local",
      grant,
    });
    await connections.connect(created.id, { accessHash: crypto.randomUUID() });
    const parent = await held(created.id);
    expect(parent).toMatchObject(grant);
    expect(coveredPluginServers(parent)).toEqual([
      {
        pluginId: server.pluginId,
        transportId: server.serverId,
        deviceId: mac,
        access: "read",
        tools: selected.tools,
      },
    ]);
    const execution = await admit(created.id);
    expect(() => assertPluginDelegation(execution, grant, "auto")).not.toThrow();
    for (const resource of [
      { ...selected, tools: ["other"] },
      { ...selected, accounts: [{ ...account, tools: ["post"] }] },
    ])
      expect(() =>
        assertPluginDelegation(execution, { ...grant, resources: [resource] }, "auto"),
      ).toThrow();
    // A replacement grant without files or tool lists takes files away and chooses all tools.
    const replacement = {
      scope: "selected" as const,
      tasks: true,
      resources: [{ ...row, accounts: [account] }],
    };
    const edit = await connections.update(f.userId, {
      connectionId: created.id,
      grant: replacement,
      expectedRevision: 1,
    });
    expect(edit.connection.grant).toEqual(replacement);
    expect(edit.narrowed).toBe(true);
    await connections.update(f.userId, {
      connectionId: created.id,
      grant: { ...grant, files: [], resources: [{ ...selected, tools: ["list"] }] },
      expectedRevision: edit.connection.grantRevision!,
    });
    const child = intersectHeldGrants(parent, await held(created.id));
    expect(child).not.toHaveProperty("files");
    expect(coveredPluginServers(child)[0]?.tools).toEqual(["list"]);
    expect(child).toMatchObject({
      resources: [{ tools: ["list"], accounts: [{ tools: ["list"] }] }],
    });
  });

  it("a whole computer holds what is homed or approved there, now or later, and nothing else", async ({
    storeFixture,
  }) => {
    const { f, database, mac, otherMac, profile, approval, connect, held, admit } =
      await coveringFixture(storeFixture);
    const homed = await profile("person");
    const engine = await profile("engine-sign-in");
    const archived = await profile("person", true);
    const app = await approval(mac, "app", "notes");

    const elsewhere = await approval(otherMac, "app", "mail");
    const server = await seedLocalServer(database, f.runnerId, f.userId);
    // The fixture's computer is the one that hosts the Home.
    expect(
      (
        await database
          .selectFrom("devices")
          .select("kind")
          .where("id", "=", mac as never)
          .executeTakeFirstOrThrow()
      ).kind,
    ).toBe("home");
    const id = await connect([{ kind: "device", deviceId: mac }], "full-access");

    const grant = await held(id);
    if (grant.scope !== "selected") throw new Error("selected");
    // What it covers is named as the Home holds it: what is on that Mac. On the computer that
    // hosts the Home the device is not held as itself, so nothing reads it as a shell there.
    expect(grant.resources).not.toContainEqual({ kind: "device", deviceId: mac });
    expect(grant.resources).toEqual(
      expect.arrayContaining([
        { kind: "device-apps", deviceId: mac },
        { kind: "guest-browser", deviceId: mac },
        { kind: "browser-profile", profileId: homed },
      ]),
    );
    expect(coveredPluginServers(grant)).toEqual([
      {
        pluginId: server.pluginId,
        transportId: server.serverId,
        deviceId: mac,
        access: "read-write",
      },
    ]);
    const named = JSON.stringify(grant);
    // Never the AI engine's sign-in profile, an archived one, or anything on another device.
    for (const absent of [engine, archived, elsewhere]) expect(named).not.toContain(absent);

    const execution = await admit(id);
    expect(
      authorizeTarget(execution, {
        kind: "plugin",
        target: { kind: "installed", pluginId: server.pluginId },
      }),
    ).toBeNull();
    const mailOnMac = (approvalId: string, deviceId = mac) =>
      ({
        kind: "device-thing",
        deviceId,
        thing:
          approvalId === app ? "app:macos:com.example.notes" : "app:macos:com.example.elsewhere",
        app: {
          displayName: "Notes",
          bundleId: approvalId === app ? "com.example.notes" : "com.example.elsewhere",
          teamId: null,
        },
      }) as const;
    expect(authorizeTarget(execution, mailOnMac(app))).toBe("read-write");
    expect(authorizeTarget(execution, mailOnMac(elsewhere, otherMac))).toBeNull();
    expect(authorizeTarget(execution, { kind: "guest-browser", deviceId: mac })).toBe("read-write");
    expect(authorizeTarget(execution, { kind: "guest-browser", deviceId: otherMac })).toBeNull();
    // Even at Full access: a shell to the Home's own computer reaches its database and keys, which
    // only everything holds.
    expect(execution.mode).toBe("full-access");
    expect(authorizeTarget(execution, { kind: "shell", deviceId: mac })).toBeNull();
    expect(authorizeTarget(execution, { kind: "shell", deviceId: otherMac })).toBeNull();
    // Files, forwarding and mini-apps are no device's: only everything holds them.
    expect(authorizeTarget(execution, { kind: "device" })).toBeNull();

    // The profile homed there is admitted; one it does not hold reads as one that does not exist.
    await expect(admit(id, { kind: "browser-profile", profileId: homed })).resolves.toBeTruthy();
    for (const profileId of [engine, archived, createId("browserProfile")])
      await expect(admit(id, { kind: "browser-profile", profileId })).rejects.toMatchObject({
        code: "not_found",
        message: "That item is unavailable.",
      });

    const lent = async () =>
      (await lentDeviceThings(database, f.userId, await held(id))).map(({ id }) => id);
    expect(await lent()).toEqual([app]);
    expect(await reachesTarget(database, execution, mailOnMac(app))).toBe(true);
    expect(await reachesTarget(database, execution, mailOnMac(elsewhere, otherMac))).toBe(false);

    // An app approved there after the grant was given (as automatic approval makes one) is covered
    // at once, with no change to the grant.
    const revision = execution.agentConnection!.grantRevision;
    const later = await approval(mac, "app", "maps");
    expect(await lent()).toContain(later);
    expect((await admit(id)).agentConnection!.grantRevision).toBe(revision);
    // A blocked approval is the person's last word on that app: covered or not, it lends nothing.
    await database
      .updateTable("deviceRules")
      .set({ rule: "refuse" })
      .where("deviceId", "=", mac as never)
      .where("thing", "=", "app:macos:com.example.maps")
      .execute();
    expect(await lent()).not.toContain(later);
    // An app never approved there is no approval row: nothing to lend, whatever the grant covers.
    expect(
      await reachesTarget(database, await admit(id), mailOnMac(`con_${crypto.randomUUID()}`)),
    ).toBe(false);
  });

  it("a shell under a whole device: another computer's, never the Home's own; everything holds both", async ({
    storeFixture,
  }) => {
    const { f, mac, otherMac, connections, connect, held, admit } =
      await coveringFixture(storeFixture);
    // Another of the person's computers, whole, at Full access: its shell, as before.
    const other = await connect([{ kind: "device", deviceId: otherMac }], "full-access");
    expect(await held(other)).toMatchObject({
      resources: expect.arrayContaining([{ kind: "device", deviceId: otherMac }]),
    });
    const otherExecution = await admit(other);
    expect(otherExecution.mode).toBe("full-access");
    expect(authorizeTarget(otherExecution, { kind: "shell", deviceId: otherMac })).toBe(
      "read-write",
    );
    expect(authorizeTarget(otherExecution, { kind: "shell", deviceId: mac })).toBeNull();

    // Both whole, at Full access: still no shell to the computer that hosts the Home.
    const both = await connect(
      [
        { kind: "device", deviceId: mac },
        { kind: "device", deviceId: otherMac },
      ],
      "full-access",
    );
    const bothExecution = await admit(both);
    expect(authorizeTarget(bothExecution, { kind: "shell", deviceId: mac })).toBeNull();
    expect(authorizeTarget(bothExecution, { kind: "shell", deviceId: otherMac })).toBe(
      "read-write",
    );

    // Everything holds every device's shell, the Home's own included, exactly as before.
    const created = await connections.create({
      userId: f.userId,
      label: "Everything",
      clientName: "Everything",
      accessMode: "full-access",
      resource: "http://localhost/mcp",
      expiresAt: new Date(Date.now() + 60_000),
      grant: { scope: "everything" },
    });
    await connections.connect(created.id, { accessHash: `hash-${created.id}` });
    const everything = await admit(created.id);
    expect(authorizeTarget(everything, { kind: "shell", deviceId: mac })).toBe("read-write");
    expect(authorizeTarget(everything, { kind: "shell", deviceId: otherMac })).toBe("read-write");
  });

  it("all apps or the Guest browser of a computer hold only those; a whole phone, its screen and data", async ({
    storeFixture,
  }) => {
    const { f, database, mac, phone, profile, approval, connect, held, admit } =
      await coveringFixture(storeFixture);
    const homed = await profile("person");
    const app = await approval(mac, "app", "notes");

    const screen = await approval(phone, "screen");
    const phoneData = await approval(phone, "data", "photos");
    await seedLocalServer(database, f.runnerId, f.userId);

    const apps = await connect([{ kind: "device-apps", deviceId: mac }]);
    expect(await held(apps)).toEqual({
      scope: "selected",
      tasks: false,
      resources: [{ kind: "device-apps", deviceId: mac }],
    });
    expect(
      (await lentDeviceThings(database, f.userId, await held(apps))).map(({ id }) => id),
    ).toEqual([app]);
    const appsExecution = await admit(apps);
    expect(authorizeTarget(appsExecution, { kind: "guest-browser", deviceId: mac })).toBeNull();
    expect(authorizeTarget(appsExecution, { kind: "shell", deviceId: mac })).toBeNull();
    await expect(admit(apps, { kind: "browser-profile", profileId: homed })).rejects.toMatchObject({
      code: "not_found",
    });

    const guest = await connect([{ kind: "guest-browser", deviceId: mac }]);
    const guestExecution = await admit(guest);
    expect(authorizeTarget(guestExecution, { kind: "guest-browser", deviceId: mac })).toBe(
      "read-write",
    );
    expect(await lentDeviceThings(database, f.userId, await held(guest))).toEqual([]);

    const wholePhone = await connect([{ kind: "device", deviceId: phone }]);
    const phoneGrant = await held(wholePhone);
    expect(agentGrantToolFamilies(phoneGrant)).toEqual(new Set(["computer", "plugins"]));
    // A phone has no apps to cover and no Guest browser: its screen and its data, by name.
    expect(JSON.stringify(phoneGrant)).not.toMatch(/device-apps|guest-browser/u);
    expect(
      (await lentDeviceThings(database, f.userId, phoneGrant)).map(({ id }) => id).sort(),
    ).toEqual([screen, phoneData].sort());

    const photos = { kind: "device-thing", deviceId: phone, thing: "photos" } as const;
    const limited = await held(
      await connect([
        { kind: "device", deviceId: phone },
        { ...photos, access: "read" },
      ]),
    );
    expect(agentGrantAccess(limited, photos)).toBe("read");
    expect(agentGrantToolFamilies(limited)).toEqual(new Set(["computer", "plugins"]));

    await database
      .updateTable("devices")
      .set({ platform: "android" })
      .where("id", "=", phone)
      .execute();
    expect(agentGrantToolFamilies(await held(wholePhone))).toEqual(new Set(["computer"]));
  });

  it("judges mentioned apps by the device's current rules and the full identity in the grant", async ({
    storeFixture,
  }) => {
    const { f, database, otherMac, approval, connect, held } = await coveringFixture(storeFixture);
    await sql`update devices set access_policy = access_policy || '{"rules":{"preset":"allow","kept":{"browser":true,"runTasks":true,"forwarding":false}}}'::jsonb where id=${otherMac}`.execute(
      database,
    );
    const app = { bundleId: "com.example.notes", displayName: "Notes", teamId: null };
    const notes = { type: "computer-app", machineId: otherMac, name: "Notes", app } as const;
    const outside = { ...notes, machineId: createId("device") };
    const changed = { ...notes, app: { ...app, teamId: "ABCDEFGHIJ" } };
    const hidden = { type: "text", text: ungrantedPlaceText };
    const grant = await held(await connect([{ kind: "device-apps", deviceId: otherMac }]));
    const read = () => grantedContent(database, f.userId, grant, [notes, outside, changed]);
    const before = await read();
    expect([notes, outside].map(before)).toEqual([notes, hidden]);
    await approval(otherMac, "app", "notes");
    const pinned = await read();
    expect([notes, changed].map(pinned)).toEqual([notes, hidden]);
    await database
      .updateTable("deviceRules")
      .set({ rule: "refuse" })
      .where("deviceId", "=", otherMac)
      .execute();
    expect((await read())(notes)).toEqual(hidden);
  });

  it("a device agents may not use admits nothing there, though the grant still names it", async ({
    storeFixture,
  }) => {
    const { f, database, mac, approval, connect, held, admit } =
      await coveringFixture(storeFixture);
    const calendar = await approval(mac, "app", "calendar");
    const id = await connect([{ kind: "device", deviceId: mac }]);
    await database
      .updateTable("devices")
      .set({ kind: "computer" })
      .where("id", "=", mac as never)
      .execute();
    const policy = async () =>
      (
        await database
          .selectFrom("devices")
          .select("accessPolicy")
          .where("id", "=", mac as never)
          .executeTakeFirstOrThrow()
      ).accessPolicy;
    const agentsOff = async () =>
      (
        await database
          .selectNoFrom(environmentAgentsOff(f.environmentId).as("off"))
          .executeTakeFirstOrThrow()
      ).off;
    const set = (use: boolean) =>
      database
        .updateTable("devices")
        .set({
          accessPolicy: sql`${JSON.stringify({
            use,
            browser: true,
            apps: true,
            agents: true,
            reach: "owner",
            commands: true,
            forwarding: true,
            shares: [],
          })}::jsonb` as never,
        })
        .where("id", "=", mac as never)
        .execute();
    const everything = ["browser", "apps", "files", "commands", "agents", "apple-calendar"];

    await set(true);
    const heldWhileOn = await held(id);
    const on = await policy();
    expect(everything.map((capability) => deviceSwitchAdmits(on, capability))).toEqual(
      everything.map(() => true),
    );
    expect(await agentsOff()).toBe(false);

    await set(false);
    const off = await policy();
    // Every capability, the allowed ones and an app's included, and where tasks run.
    expect(everything.map((capability) => deviceSwitchAdmits(off, capability))).toEqual(
      everything.map(() => false),
    );
    expect(await agentsOff()).toBe(true);
    // The connection's standing is its grant, unchanged: the device's switch is its own term, so
    // turning it on again needs no new grant.
    expect(heldWhileOn.scope === "selected" && heldWhileOn.resources.length).toBeGreaterThan(0);
    expect(await held(id)).toEqual(heldWhileOn);
    expect(authorizeTarget(await admit(id), { kind: "shell", deviceId: mac })).toBe("read-write");
    expect(
      (await lentDeviceThings(database, f.userId, await held(id))).map(({ id }) => id),
    ).not.toContain(calendar);
    // Discovery keeps the saved grant visible while the switch blocks calls above.
    expect(
      (await shownDeviceThings(database, f.userId, await held(id))).map(({ id }) => id),
    ).toContain(calendar);
  });

  it("a removed device grants nothing, and no other device takes its place", async ({
    storeFixture,
  }) => {
    const { f, database, otherMac, approval, connections, connect, held, admit } =
      await coveringFixture(storeFixture);
    const app = await approval(otherMac, "app", "mail");
    const id = await connect([{ kind: "device", deviceId: otherMac }]);
    expect(
      (await lentDeviceThings(database, f.userId, await held(id))).map(({ id }) => id),
    ).toEqual([app]);

    await database
      .updateTable("devices")
      .set({ removedAt: new Date() })
      .where("id", "=", otherMac as never)
      .execute();
    // Its stored resource stays as the person left it; the Home holds nothing of it.
    expect(await held(id)).toEqual({ scope: "selected", tasks: false, resources: [] });
    expect(await lentDeviceThings(database, f.userId, await held(id))).toEqual([]);
    expect(authorizeTarget(await admit(id), { kind: "shell", deviceId: otherMac })).toBeNull();
    const stored = (await connections.list(f.userId)).find((row) => row.id === id)!;
    expect(stored.grant).toEqual({
      scope: "selected",
      tasks: false,
      resources: [{ kind: "device", deviceId: otherMac }],
    });
    // A new device is a new id: nothing the old one was given reaches it.
    const replacement = createId("device");
    await seedDevice(database, { id: replacement, ownerUserId: f.userId, name: "Other Mac" });
    await approval(replacement, "app", "mail");
    expect(await lentDeviceThings(database, f.userId, await held(id))).toEqual([]);

    // The person may still change the rest of that grant without dropping it; it cannot be given
    // again.
    const update = (resources: readonly unknown[]) =>
      connections.update(f.userId, {
        connectionId: id,
        expectedRevision: stored.grantRevision!,
        grant: { scope: "selected", tasks: true, resources } as AgentGrant,
      });
    await expect(
      connections.create({
        userId: f.userId,
        label: "Again",
        clientName: "Again",
        accessMode: "approval-required",
        resource: "http://localhost/mcp",
        grant: {
          scope: "selected",
          tasks: false,
          resources: [{ kind: "device", deviceId: otherMac }],
        } as AgentGrant,
      }),
    ).rejects.toMatchObject({ code: "bad_request", reason: "grant-device-unavailable" });
    await expect(update([{ kind: "device", deviceId: otherMac }])).resolves.toMatchObject({
      narrowed: false,
    });
  });

  it("is refused for a device that is not the person's, and apps or Guest on a phone", async ({
    storeFixture,
  }) => {
    const { f, database, phone, connections } = await coveringFixture(storeFixture);
    const create = (resources: readonly unknown[]) =>
      connections.create({
        userId: f.userId,
        label: "Refused",
        clientName: "Refused",
        accessMode: "approval-required",
        resource: "http://localhost/mcp",
        grant: { scope: "selected", tasks: false, resources } as AgentGrant,
      });
    const other = createId("user");
    await database
      .insertInto("users")
      .values({
        id: other,
        displayName: "Other",
        email: `other-${other}@invalid.test`,
        emailVerified: true,
      })
      .execute();
    const theirs = createId("device");
    await seedDevice(database, { id: theirs, ownerUserId: other, name: "Their Mac" });
    for (const resources of [
      [{ kind: "device", deviceId: theirs }],
      [{ kind: "guest-browser", deviceId: createId("device") }],
    ])
      await expect(create(resources)).rejects.toMatchObject({
        code: "bad_request",
        reason: "grant-device-unavailable",
      });
    for (const kind of ["device-apps", "guest-browser"])
      await expect(create([{ kind, deviceId: phone }])).rejects.toMatchObject({
        code: "bad_request",
        reason: "grant-device-kind",
      });
    await expect(create([{ kind: "device", deviceId: phone }])).resolves.toBeTruthy();
  });
});
