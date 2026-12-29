import { randomUUID } from "node:crypto";
import { sql } from "kysely";
import { expect } from "vitest";
import {
  AgentConnectionStore,
  AgentStopped,
  PluginAgentStore,
  PluginStore,
  admitCommand,
  admitExecution,
  directOperationsAllowed,
  liveAgentConnection,
  resumeAgent,
  stopAgent,
  type AuthoritySubject,
} from "@opensteer/database";
import { describeStore } from "@opensteer/database/test-support/store";
import { AgentConnectionIdSchema, type AgentGrant, type UserId } from "@opensteer/core";
import { AgentWorkService, OperationOutcomeUnknown } from "../agent-work/agent-work-service.js";
import { AgentCallerResolver } from "../mcp/agent-caller.js";
import { OpensteerMcpService } from "../mcp/opensteer-mcp-service.js";
import { PluginCatalogue } from "./plugin-catalogue.js";
import { PagePlugins } from "./plugin-publish.test-support.js";

const everything = { scope: "everything" } as const;
const tasksOnly = { scope: "selected", tasks: true, resources: [] } as const;
const person = { kind: "person" } as const;

describeStore("plugin connections", (test) => {
  test("a delegated plugin cannot add a tool and loses it when its parent does", async ({
    storeFixture,
  }) => {
    const { database, startRunFixture } = storeFixture;
    const { userId } = await startRunFixture("plugin-parent-tools");
    const connections = new AgentConnectionStore(database);
    const grant = (tools: string[]): AgentGrant => ({
      scope: "selected",
      tasks: false,
      resources: [
        { kind: "plugin", access: "read", target: { kind: "installed", pluginId: "mail" }, tools },
      ],
    });
    const parent = await connections.create({
      userId,
      label: "Publisher",
      clientName: "Publisher",
      accessMode: "auto",
      resource: "local",
      grant: grant(["list", "read"]),
    });
    await connections.connect(parent.id, { accessHash: randomUUID() });
    const app = await new PagePlugins(database).commit({
      scope: {
        userId,
        threadId: null,
        runId: null,
        callerKey: `connection:${parent.id}`,
        originConnectionId: parent.id,
      },
      name: "Reader",
      publishKey: randomUUID(),
      html: { sha256: "a".repeat(64), sizeBytes: 20 },
    });
    const bind = (tools: string[]) =>
      connections.bindPlugin({
        userId,
        pluginId: app.appId,
        version: app.version,
        subject: { kind: "connection", agentConnectionId: parent.id },
        connection: { grant: grant(tools), accessMode: "auto" },
        widening: "parent-delegation",
      });
    await expect(bind(["read", "other"])).rejects.toMatchObject({
      code: "forbidden",
      reason: "wider-delegation",
    });
    await bind(["read", "list"]);
    const child = await connections.pluginBinding(userId, app.appId, app.version);
    await connections.update(userId, {
      connectionId: parent.id,
      expectedRevision: 1,
      grant: grant(["list"]),
    });
    const held = await liveAgentConnection(database, userId, child!.id, { acting: false });
    expect(held.grant).toMatchObject(grant(["list"]));
  });
  for (const version of [1, 2] as const) {
    test(`joins live v${version} MCP ancestry and cleans the child before finishing parent Disconnect`, async ({
      storeFixture,
    }) => {
      const { database, store, startRunFixture } = storeFixture;
      const f = await startRunFixture(`plugin-parent-v${version}`);
      const connections = new AgentConnectionStore(database);
      const parent = await connections.create({
        userId: f.userId,
        label: "Publisher",
        clientName: "Publisher",
        accessMode: "auto",
        resource: "local",
        grant: version === 2 ? tasksOnly : everything,
      });
      // One approved before the grant screen kept everything, for tasks alone.
      if (version === 1)
        await database
          .updateTable("agentConnections")
          .set({ consentVersion: 1 })
          .where("id", "=", parent.id)
          .execute();
      await connections.connect(parent.id, { accessHash: randomUUID() });
      const subject: AuthoritySubject = { kind: "connection", agentConnectionId: parent.id };

      const app = await new PagePlugins(database).commit({
        scope: {
          userId: f.userId,
          threadId: null,
          runId: null,
          callerKey: `connection:${parent.id}`,
          originConnectionId: parent.id,
        },
        name: "Publisher page",
        publishKey: randomUUID(),
        html: { sha256: "a".repeat(64), sizeBytes: 20 },
      });
      const bind = (grant: AgentGrant, accessMode: "approval-required" | "auto" | "full-access") =>
        connections.bindPlugin({
          userId: f.userId,
          pluginId: app.appId,
          version: app.version,
          subject,
          connection: { grant, accessMode },
          widening: "parent-delegation",
        });

      await expect(bind(tasksOnly, "full-access")).rejects.toMatchObject({
        code: "forbidden",
        reason: "wider-delegation",
      });
      if (version === 2)
        await expect(bind(everything, "auto")).rejects.toMatchObject({
          code: "forbidden",
          reason: "wider-delegation",
        });
      await bind(version === 1 ? everything : tasksOnly, "auto");
      const child = await connections.pluginBinding(f.userId, app.appId, 1);
      expect(child).toBeDefined();
      const original = await liveAgentConnection(database, f.userId, child!.id, { acting: false });
      expect(original).toMatchObject({
        grant: version === 1 ? everything : tasksOnly,
        accessMode: "auto",
        principalKind: "plugin",
      });
      expect(directOperationsAllowed(original)).toBe(version === 2);
      expect(await connections.connect(child!.id, { accessHash: "forbidden" })).toBe(false);
      await expect(connections.authenticate("forbidden")).resolves.toBeNull();

      const callers = new AgentCallerResolver({
        store,
        runs: {
          authenticate: async () => {
            throw new Error("No Run credential supplied");
          },
        },
      });
      const mcp = new OpensteerMcpService({
        callers,
        handlers: {},
        store,
      });
      const bound = await mcp.pluginCaller(f.userId, AgentConnectionIdSchema.parse(child!.id));
      const offered = await mcp.listInternalTools(bound);
      expect(offered.some(({ name }) => name === "opensteer_task_read")).toBe(true);
      expect(offered.some(({ name }) => name === "plugin_call")).toBe(
        version === 2 && original.grant.scope === "everything",
      );

      await connections.update(f.userId, {
        connectionId: parent.id,
        expectedRevision: original.grantRevision,
        accessMode: "approval-required",
      });
      expect(
        await liveAgentConnection(database, f.userId, child!.id, { acting: false }),
      ).toMatchObject({
        accessMode: "approval-required",
        grantRevision: original.grantRevision + 1,
      });
      const pluginSubject: AuthoritySubject = { kind: "connection", agentConnectionId: child!.id };
      expect(
        (
          await admitCommand(database, {
            ownerUserId: f.userId,
            subject: pluginSubject,
            command: {
              type: "connection.token.create",
              idempotencyKey: randomUUID(),
              label: "Token",
              accessMode: "approval-required",
              grant: everything,
            },
          })
        ).answer,
      ).toBe("not_found");
      await expect(
        connections.preparePluginBinding({
          userId: f.userId,
          subject: pluginSubject,
          connection: { grant: tasksOnly, accessMode: "approval-required" },
        }),
      ).rejects.toMatchObject({
        code: "forbidden",
        reason: "caller-kind",
        message: "A plugin can't create or change a plugin connection.",
      });

      await connections.revoke(f.userId, parent.id);
      expect(
        await database
          .selectFrom("agentConnections")
          .select(["revokedAt", "cleanupCompletedAt"])
          .where("id", "=", child!.id)
          .executeTakeFirst(),
      ).toEqual({ revokedAt: expect.any(Date), cleanupCompletedAt: null });
      await expect(
        mcp.pluginCaller(f.userId, AgentConnectionIdSchema.parse(child!.id)),
      ).rejects.toMatchObject({
        code: "forbidden",
      });
      expect(await store.driveConnectionCleanups()).toMatchObject({
        failures: [],
        settled: [child!.id, parent.id],
      });
      expect(
        (await connections.list(f.userId, { includeRevoked: true })).find(
          ({ id }) => id === parent.id,
        ),
      ).toMatchObject({ state: "stopped" });
    });
  }

  test("pins a Run's proposed grant to its mode, and gives a replacement page its own binding", async ({
    storeFixture,
  }) => {
    const { database, startRunFixture } = storeFixture;
    const f = await startRunFixture("plugin-version-handover");
    const connections = new AgentConnectionStore(database);
    const apps = new PagePlugins(database);
    const scope = { userId: f.userId, threadId: f.thread.id, runId: f.run.id };
    const v1 = await apps.commit({
      scope,
      name: "Page",
      publishKey: randomUUID(),
      html: { sha256: "a".repeat(64), sizeBytes: 20 },
    });
    const subject = { kind: "binding", bindingId: `run:${f.run.id}` } as const;
    const run = await admitExecution(database, { ownerUserId: f.userId, subject });
    const requestedMode = run.mode === "auto-accept-edits" ? "approval-required" : run.mode;
    await connections.bindPlugin({
      userId: f.userId,
      pluginId: v1.appId,
      version: v1.version,
      subject,
      connection: { grant: tasksOnly, accessMode: requestedMode },
      widening: "person",
    });
    const first = await connections.pluginBinding(f.userId, v1.appId, v1.version);
    expect(first).toBeDefined();
    const v2 = await apps.commit({
      scope,
      appId: v1.appId,
      name: "Page v2",
      publishKey: randomUUID(),
      html: { sha256: "b".repeat(64), sizeBytes: 20 },
      pluginBinding: {
        userId: f.userId,
        pluginId: v1.appId,
        originConnectionId: null,
        subject: person,
        connection: { grant: everything, accessMode: "approval-required" },
        widening: "person",
      },
    });
    await expect(
      liveAgentConnection(database, f.userId, first!.id, { acting: false }),
    ).rejects.toMatchObject({
      code: "forbidden",
    });
    const second = await connections.pluginBinding(f.userId, v2.appId, v2.version);
    expect(second?.id).not.toBe(first!.id);
    await apps.rollback(f.userId, v1.appId, 1);
    await expect(
      liveAgentConnection(database, f.userId, first!.id, { acting: false }),
    ).rejects.toMatchObject({
      code: "forbidden",
    });
    const replacedFirst = await connections.pluginBinding(f.userId, v1.appId, v1.version);
    expect(replacedFirst?.id).toEqual(expect.any(String));
    expect(replacedFirst?.id).not.toBe(first!.id);
    await expect(
      liveAgentConnection(database, f.userId, replacedFirst!.id, { acting: false }),
    ).resolves.toMatchObject({
      grant: everything,
      accessMode: "approval-required",
    });

    // A version can become active twice before the cleanup worker sees that it was replaced.
    await apps.rollback(f.userId, v2.appId, v2.version);
    await expect(
      liveAgentConnection(database, f.userId, second!.id, { acting: false }),
    ).rejects.toMatchObject({
      code: "forbidden",
    });
    const replacedSecond = await connections.pluginBinding(f.userId, v2.appId, v2.version);
    expect(replacedSecond?.id).toEqual(expect.any(String));
    expect(new Set([first!.id, second!.id, replacedFirst!.id, replacedSecond!.id]).size).toBe(4);
  });

  test("an Off plugin refuses page admission for every page source", async ({ storeFixture }) => {
    const { database, startRunFixture } = storeFixture;
    const { userId } = await startRunFixture("off-plugin-page");
    // The one page check the gateway, tabs and the owner's view all make.
    const registry = {
      pageActivation: (owner: UserId, pluginId: string) =>
        new PluginCatalogue({
          plugins: new PluginStore(database),
          server: { online: () => true, observed: () => undefined, refusal: () => undefined },
          hosting: { detail: async () => ({ share: null, hosted: null }) },
          settings: new PluginAgentStore(database),
          accounts: async () => new Map(),
        }).page(owner, pluginId),
    };
    for (const pageSource of ["pages", "server", "sandbox"] as const) {
      const app = await new PagePlugins(database).commit({
        scope: { userId, threadId: null, runId: null },
        name: `Page from ${pageSource}`,
        publishKey: randomUUID(),
        html: { sha256: "a".repeat(64), sizeBytes: 20 },
      });
      if (pageSource !== "pages") {
        await database
          .updateTable("pluginVersions")
          .set({
            pageSource,
            ...(pageSource === "sandbox"
              ? { sandbox: sql`'{"deploymentId":"fixture","hasPage":true}'::jsonb`, pages: null }
              : { server: sql`'{"kind":"start"}'::jsonb`, pages: null }),
          })
          .where("pluginId", "=", app.appId)
          .where("version", "=", app.version)
          .execute();
      }
      await expect(registry.pageActivation(userId, app.appId)).resolves.toMatchObject({
        version: app.version,
      });
      // The version commit wrote the plugin's switch; the person turns it Off.
      const switched = await database
        .updateTable("pluginAgentSettings")
        .set({ decision: "refuse" })
        .where("ownerUserId", "=", userId)
        .where("pluginId", "=", app.appId)
        .executeTakeFirstOrThrow();
      expect(switched.numUpdatedRows).toBe(1n);
      await expect(registry.pageActivation(userId, app.appId)).resolves.toBeNull();
    }
  });

  for (const racing of ["activation", "Disconnect"] as const) {
    test(`includes the replacement binding when ${racing} races a handover`, async ({
      storeFixture,
    }) => {
      const { database, store, startRunFixture } = storeFixture;
      const { userId } = await startRunFixture("plugin-handover-race");
      const connections = new AgentConnectionStore(database);
      const apps = new PagePlugins(database);
      const parent = await connections.create({
        userId,
        label: "Publisher",
        clientName: "Publisher",
        accessMode: "auto",
        resource: "local",
        grant: everything,
      });
      await connections.connect(parent.id, { accessHash: randomUUID() });
      const scope = {
        userId,
        threadId: null,
        runId: null,
        callerKey: `connection:${parent.id}`,
        originConnectionId: parent.id,
      };
      const first = await apps.commit({
        scope,
        name: "Page",
        publishKey: randomUUID(),
        html: { sha256: "a".repeat(64), sizeBytes: 20 },
        pluginBinding: {
          userId,
          subject: { kind: "connection", agentConnectionId: parent.id },
          originConnectionId: parent.id,
          connection: { grant: tasksOnly, accessMode: "approval-required" },
          widening: "parent-delegation",
        },
      });
      const second = await apps.commit({
        scope,
        appId: first.appId,
        name: "Page v2",
        publishKey: randomUUID(),
        html: { sha256: "b".repeat(64), sizeBytes: 20 },
      });
      const initial = (await connections.pluginBinding(userId, second.appId, second.version))!;
      const staged = Promise.withResolvers<{ childId: string; pid: number }>();
      const release = Promise.withResolvers<void>();
      // Drive the real handover and canonical activation inside a backend transaction. Holding
      // it here exercises the row locks independently of the global sync fence.
      const handover = database.transaction().execute(async (tx) => {
        const binding = new AgentConnectionStore(tx);
        const commit = await binding.preparePluginBindingCommit(tx, {
          userId,
          pluginId: first.appId,
          originConnectionId: null,
          subject: person,
          widening: "none",
        });
        await tx
          .updateTable("plugins")
          .set({ activeVersion: first.version })
          .where("id", "=", first.appId)
          .executeTakeFirstOrThrow();
        await commit!(first.appId, first.version);
        const child = (await binding.pluginBinding(userId, first.appId, first.version))!;
        // Agents are locked by ID. A Home's own handover is behind the global sync fence, so this
        // child is there for the activation's first look; here it comes later, so it sorts last.
        const childId = `mcn_ffffffff-${randomUUID().slice(9)}`;
        await tx
          .updateTable("agentConnections")
          .set({ id: childId })
          .where("id", "=", child.id)
          .execute();
        const { rows } = await sql<{ pid: number }>`select pg_backend_pid() as pid`.execute(tx);
        staged.resolve({ childId, pid: rows[0]!.pid });
        await release.promise;
      });
      void handover.catch(staged.reject);
      const { childId, pid } = await staged.promise;
      // The activation replaces the version the handover is making active.
      const contender =
        racing === "activation"
          ? apps.rollback(userId, first.appId, second.version, first.version)
          : connections.revoke(userId, parent.id);
      void contender.catch(() => {});
      try {
        await expect
          .poll(async () => {
            const { rows } = await sql<{ waiting: boolean }>`
              select exists(select 1 from pg_stat_activity
                where ${pid} = any(pg_blocking_pids(pid)) and query like '%from "agent_connections"%'
              ) as waiting
            `.execute(database);
            return rows[0]!.waiting;
          })
          .toBe(true);
      } finally {
        release.resolve();
        await Promise.all([handover, contender]);
      }

      const bindings = await database
        .selectFrom("agentConnections")
        .selectAll()
        .where("pluginId", "=", first.appId)
        .execute();
      expect(bindings.find(({ id }) => id === initial.id)?.revokedAt).toBeInstanceOf(Date);
      const replacement = bindings.find(({ id }) => id === childId);
      expect(replacement?.revokedAt).toBeInstanceOf(Date);
      if (racing === "activation") {
        const registry = await new PluginStore(database).get(userId, first.appId);
        const live = bindings.filter(({ revokedAt }) => revokedAt === null);
        expect(live).toEqual([
          expect.objectContaining({
            pluginVersion: second.version,
            pluginActivationGeneration: registry!.activationGeneration,
            parentConnectionId: parent.id,
            accessMode: "approval-required",
            grant: tasksOnly,
          }),
        ]);
        expect(await connections.pluginBinding(userId, first.appId, second.version)).toEqual({
          id: live[0]!.id,
        });
      } else {
        expect(replacement).toMatchObject({
          parentConnectionId: parent.id,
          cleanupRequestedAt: expect.any(Date),
          cleanupCompletedAt: null,
        });
        expect(await store.driveConnectionCleanups()).toMatchObject({
          failures: [],
          settled: expect.arrayContaining([childId, parent.id]),
        });
      }
    });
  }

  test("narrows an inherited binding to the publishing connection's current grant and mode", async ({
    storeFixture,
  }) => {
    const { database, startRunFixture } = storeFixture;
    const { userId } = await startRunFixture("plugin-inherited-binding");
    const connections = new AgentConnectionStore(database);
    const parent = await connections.create({
      userId,
      label: "Publisher",
      clientName: "Publisher",
      accessMode: "full-access",
      resource: "local",
      grant: everything,
    });
    await connections.connect(parent.id, { accessHash: randomUUID() });
    const appStore = new PagePlugins(database);
    const subject = { kind: "connection", agentConnectionId: parent.id } as const;
    const scope = {
      userId,
      threadId: null,
      runId: null,
      callerKey: `connection:${parent.id}`,
      originConnectionId: parent.id,
    };
    const first = await appStore.commit({
      scope,
      name: "Page",
      publishKey: randomUUID(),
      html: { sha256: "a".repeat(64), sizeBytes: 20 },
      pluginBinding: {
        userId,
        subject,
        originConnectionId: parent.id,
        connection: { grant: everything, accessMode: "full-access" },
        widening: "parent-delegation",
      },
    });
    const original = await connections.pluginBinding(userId, first.appId, first.version);
    expect(original?.id).toEqual(expect.any(String));
    await connections.update(userId, {
      connectionId: parent.id,
      expectedRevision: (await liveAgentConnection(database, userId, parent.id, { acting: false }))
        .grantRevision,
      grant: tasksOnly,
      accessMode: "approval-required",
    });
    const next = await appStore.commit({
      appId: first.appId,
      scope,
      name: "Page",
      publishKey: randomUUID(),
      html: { sha256: "b".repeat(64), sizeBytes: 20 },
      pluginBinding: {
        userId,
        pluginId: first.appId,
        subject,
        originConnectionId: parent.id,
        widening: "none",
      },
    });
    const carried = await connections.pluginBinding(userId, next.appId, next.version);
    expect(carried?.id).toEqual(expect.any(String));
    expect(carried?.id).not.toBe(original?.id);
    await expect(
      liveAgentConnection(database, userId, carried!.id, { acting: false }),
    ).resolves.toMatchObject({
      grant: tasksOnly,
      accessMode: "approval-required",
    });
    expect(
      await database
        .selectFrom("agentConnections")
        .select(["parentConnectionId", "grant", "accessMode"])
        .where("id", "=", carried!.id)
        .executeTakeFirst(),
    ).toEqual({
      parentConnectionId: parent.id,
      grant: tasksOnly,
      accessMode: "approval-required",
    });
  });

  test("stops a published page with the agent that made it, until the agent resumes", async ({
    storeFixture,
  }) => {
    const { database, startRunFixture } = storeFixture;
    const { userId } = await startRunFixture("plugin-parent-stop");
    const connections = new AgentConnectionStore(database);
    const parent = await connections.create({
      userId,
      label: "Publisher",
      clientName: "Publisher",
      accessMode: "full-access",
      resource: "local",
      grant: everything,
    });
    await connections.connect(parent.id, { accessHash: randomUUID() });
    const app = await new PagePlugins(database).commit({
      scope: { userId, threadId: null, runId: null, originConnectionId: parent.id },
      name: "Publisher page",
      publishKey: randomUUID(),
      html: { sha256: "a".repeat(64), sizeBytes: 20 },
      pluginBinding: {
        userId,
        originConnectionId: parent.id,
        subject: { kind: "connection", agentConnectionId: parent.id },
        connection: { grant: everything, accessMode: "full-access" },
        widening: "parent-delegation",
      },
    });
    const child = await connections.pluginBinding(userId, app.appId, app.version);
    const acts = () => liveAgentConnection(database, userId, child!.id, { acting: true });
    const agent = { userId, connectionId: AgentConnectionIdSchema.parse(parent.id) };
    await expect(acts()).resolves.toMatchObject({ principalKind: "plugin" });
    const plugin = { userId, connectionId: AgentConnectionIdSchema.parse(child!.id) };
    expect(await stopAgent(database, agent)).toMatchObject({
      connectionIds: [agent.connectionId, plugin.connectionId],
    });
    await expect(acts()).rejects.toBeInstanceOf(AgentStopped);
    // One made for it while it is stopped carries no Stop of its own, and is held by the agent's.
    const made = database
      .updateTable("agentConnections")
      .set({ stoppedAt: null })
      .where("id", "=", plugin.connectionId);
    await made.execute();
    await expect(acts()).rejects.toBeInstanceOf(AgentStopped);
    await resumeAgent(database, agent);
    await expect(acts()).resolves.toMatchObject({ principalKind: "plugin" });
    // Stopped with the agent, it goes on with it; stopped by itself before, it stays stopped.
    await stopAgent(database, agent);
    await resumeAgent(database, agent);
    await expect(acts()).resolves.toMatchObject({ principalKind: "plugin" });
    await stopAgent(database, plugin);
    await stopAgent(database, agent);
    expect(await resumeAgent(database, agent)).toEqual({ resumed: true });
    await expect(acts()).rejects.toBeInstanceOf(AgentStopped);
  });

  for (const ending of ["before-send", "after-send", "child-stop", "parent-stop"] as const) {
    test(`settles a bound page's direct work at ${ending}`, async ({ storeFixture }) => {
      const { database, store, startRunFixture } = storeFixture;
      const { userId } = await startRunFixture(`plugin-${ending}`);
      const connections = new AgentConnectionStore(database);
      const parent = await connections.create({
        userId,
        label: "Publisher",
        clientName: "Publisher",
        accessMode: "full-access",
        resource: "local",
        grant: everything,
      });
      await connections.connect(parent.id, { accessHash: randomUUID() });
      const app = await new PagePlugins(database).commit({
        scope: { userId, threadId: null, runId: null, originConnectionId: parent.id },
        name: "Publisher page",
        publishKey: randomUUID(),
        html: { sha256: "a".repeat(64), sizeBytes: 20 },
        pluginBinding: {
          userId,
          originConnectionId: parent.id,
          subject: { kind: "connection", agentConnectionId: parent.id },
          connection: {
            grant: everything,
            accessMode: ending === "before-send" ? "approval-required" : "full-access",
          },
          widening: "parent-delegation",
        },
      });
      const child = await connections.pluginBinding(userId, app.appId, app.version);
      expect(child).toBeDefined();
      const agentWork = new AgentWorkService({ store, holdMs: 0 });
      const childId = AgentConnectionIdSchema.parse(child!.id);
      const sent = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const operationKey = randomUUID();
      let executions = 0;
      const operation = agentWork.run({
        ownerUserId: userId,
        agentConnectionId: childId,
        operationKey,
        tool: "plugin_call",
        input: { action: "write" },
        calls: "Change the document",
        effect: "write",
        target: {
          grant: { kind: "plugin", target: { kind: "installed", pluginId: app.appId } },
          name: "Publisher page",
          device: null,
        },
        execute: async () => {
          executions += 1;
          sent.resolve();
          await release.promise;
          throw new OperationOutcomeUnknown();
        },
      });
      try {
        if (ending === "before-send") {
          expect(await operation).toMatchObject({ status: "pending" });
          await connections.revoke(userId, parent.id);
          await store.driveConnectionCleanups();
          expect(executions).toBe(0);
        } else {
          await Promise.race([operation, sent.promise]);
          expect(executions).toBe(1);
          if (ending === "child-stop") {
            expect(await agentWork.stop({ ownerUserId: userId, connectionId: childId })).toEqual({
              stopped: true,
              connectionIds: [childId],
              stoppedAt: expect.any(Date),
            });
            expect(
              await liveAgentConnection(database, userId, parent.id, { acting: false }),
            ).toMatchObject({
              principalKind: "mcp",
            });
          } else if (ending === "parent-stop")
            await agentWork.stop({
              ownerUserId: userId,
              connectionId: AgentConnectionIdSchema.parse(parent.id),
            });
          else await connections.revoke(userId, parent.id);
          release.resolve();
          if (ending === "child-stop" || ending === "parent-stop")
            await expect(operation).rejects.toMatchObject({
              receipt: { status: "unknown", ending: "stopped" },
            });
          else expect(await operation).toMatchObject({ status: "unknown" });
        }
      } finally {
        release.resolve();
      }
      const receipt = await database
        .selectFrom("agentOperations")
        .select(["outcome", "handedOffAt"])
        .where("operationKey", "=", operationKey)
        .executeTakeFirstOrThrow();
      if (ending === "before-send") expect(receipt.handedOffAt).toBeNull();
      else expect(receipt).toMatchObject({ outcome: "unknown", handedOffAt: expect.any(Date) });
      if (ending === "after-send")
        expect(await store.driveConnectionCleanups()).toMatchObject({
          failures: [],
          settled: [child!.id, parent.id],
        });
    });
  }
});
