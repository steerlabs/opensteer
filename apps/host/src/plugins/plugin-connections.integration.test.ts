import { randomUUID } from "node:crypto";
import { expect } from "vitest";
import {
  AgentConnectionStore,
  AppStore,
  admitCommand,
  admitExecution,
  directOperationsAllowed,
  liveAgentConnection,
  type AuthoritySubject,
} from "@opensteer/database";
import { describeStore } from "@opensteer/database/test-support/store";
import type { AgentGrant } from "@opensteer/core";
import { AgentCallerResolver } from "../mcp/agent-caller.js";
import { OpensteerMcpService } from "../mcp/opensteer-mcp-service.js";

const everything = { scope: "everything" } as const;
const tasksOnly = { scope: "selected", tasks: true, resources: [] } as const;
const person = { kind: "person" } as const;

describeStore("plugin connections", (test) => {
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
        ...(version === 2 ? { grant: tasksOnly } : {}),
      });
      await connections.connect(parent.id, { accessHash: randomUUID() });
      const subject: AuthoritySubject = { kind: "connection", agentConnectionId: parent.id };

      const app = await new AppStore(database).commit({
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
        });

      await expect(bind(tasksOnly, "full-access")).rejects.toMatchObject({ code: "not_found" });
      if (version === 2)
        await expect(bind(everything, "auto")).rejects.toMatchObject({ code: "not_found" });
      await bind(version === 1 ? everything : tasksOnly, "auto");
      const child = await connections.pluginBinding(f.userId, app.appId, 1);
      expect(child).toBeDefined();
      const original = await liveAgentConnection(database, f.userId, child!.id);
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
        publicUrl: new URL("https://fixture.invalid"),
      });
      const bound = await mcp.pluginCaller(f.userId, child!.id);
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
      expect(await liveAgentConnection(database, f.userId, child!.id)).toMatchObject({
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
      ).rejects.toMatchObject({ code: "not_found" });

      await connections.revoke(f.userId, parent.id);
      expect(
        await database
          .selectFrom("agentConnections")
          .select(["revokedAt", "cleanupCompletedAt"])
          .where("id", "=", child!.id)
          .executeTakeFirst(),
      ).toEqual({ revokedAt: expect.any(Date), cleanupCompletedAt: null });
      await expect(mcp.pluginCaller(f.userId, child!.id)).rejects.toMatchObject({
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
    const apps = new AppStore(database);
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
    });
    const first = await connections.pluginBinding(f.userId, v1.appId, v1.version);
    expect(first).toBeDefined();
    const v2 = await apps.commit({
      scope,
      appId: v1.appId,
      name: "Page v2",
      publishKey: randomUUID(),
      html: { sha256: "b".repeat(64), sizeBytes: 20 },
    });
    await expect(liveAgentConnection(database, f.userId, first!.id)).rejects.toMatchObject({
      code: "forbidden",
    });
    await connections.bindPlugin({
      userId: f.userId,
      pluginId: v2.appId,
      version: v2.version,
      subject: person,
      connection: { grant: everything, accessMode: "approval-required" },
    });
    const second = await connections.pluginBinding(f.userId, v2.appId, v2.version);
    expect(second?.id).not.toBe(first!.id);
    await apps.rollback(f.userId, v1.appId, 1);
    await expect(liveAgentConnection(database, f.userId, first!.id)).rejects.toMatchObject({
      code: "forbidden",
    });
    expect(await connections.pluginBinding(f.userId, v1.appId, v1.version)).toBeUndefined();
  });
});
