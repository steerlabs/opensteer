import { randomUUID } from "node:crypto";
import { namesUnofferedTool } from "@opensteer/agent-tools";
import { connectionStateAreas, stateAreas } from "@opensteer/agent-tools/tools";
import { hiddenTargetMessage, createId, type AgentGrant } from "@opensteer/core";
import { commandTable } from "@opensteer/protocol/command-table";
import { TriggerStore } from "@opensteer/database";
import { seedDevice } from "../mcp/device-approvals.test-support.js";
import { seedServerPlugin } from "../plugins/plugin-publish.test-support.js";
import { expect, it } from "vitest";
import { dispatchCallerRun } from "../runtime/private-machine-host.test-support.js";
import { hostInternalRoutePaths } from "../server/internal-routes.js";
import { commandHome } from "./command-home.test-support.js";

it("keeps public catalogs, direct refusals and state consistent across MCP sessions", async () => {
  const close: (() => Promise<unknown>)[] = [];
  try {
    const { host, owner, machine, runFor, mcp, connect, task, call, rename } =
      await commandHome(close);
    const profile = (name: string) =>
      host.store.createBrowserProfile({
        name,
        ownerId: owner,
        homeRunnerId: machine.runnerId,
        idempotencyKey: randomUUID(),
      });
    const shared = await profile("Shared");
    const hidden = await profile("Private profile 918");
    const deviceId = await host.store.requireSelfDeviceId(machine.runnerId);
    const db = host.store.database;
    const privateDevice = createId("device");
    await seedDevice(db, { id: privateDevice, ownerUserId: owner, name: "Personal computer" });
    const privatePlugin = await seedServerPlugin(db, {
      ownerId: owner,
      runnerId: machine.runnerId,
      name: "Personal server",
    });
    const privateTask = await task("Personal task", "full-access");
    const automation = await new TriggerStore(db).create({
      actorThreadId: null,
      anchorThreadId: privateTask,
      createdBy: owner,
      idempotencyKey: randomUUID(),
      name: "Personal automation",
      script: { interpreter: null, text: "console.log('ok')" },
      source: {
        kind: "schedule",
        schedule: { expression: "0 9 * * *", kind: "cron", timezone: "UTC" },
      },
    });
    const tab = createId("tab");
    await db
      .insertInto("personalTabs")
      .values({
        id: tab,
        ownerId: owner,
        kind: "page",
        computerId: deviceId,
        title: "Private tab",
        url: "https://example.test/",
        profileId: hidden.id,
        profileName: hidden.name,
        pluginId: null,
        windowId: null,
        windowApp: null,
        pageBinding: null,
        favicon: null,
        iconRef: null,
        openerTabId: null,
        openedBy: JSON.stringify("person"),
        createdAt: new Date(),
        updatedAt: new Date(),
        closedAt: null,
        closedPosition: null,
      } as never)
      .execute();
    let privateRequest: string | undefined;
    const grants: Record<string, AgentGrant> = {
      everything: { scope: "everything" },
      auto: { scope: "everything" },
      supervised: { scope: "everything" },
      tasks: { scope: "selected", tasks: true, resources: [] },
      browser: {
        scope: "selected",
        tasks: false,
        resources: [{ kind: "browser-profile", profileId: shared.id }],
      },
      computer: { scope: "selected", tasks: false, resources: [{ kind: "device", deviceId }] },
      plugin: {
        scope: "selected",
        tasks: false,
        resources: [
          { kind: "plugin", target: { kind: "installed", pluginId: "app_matrix" }, access: "read" },
        ],
      },
    };
    const sessions: [string, Awaited<ReturnType<typeof runFor>>, AgentGrant?][] = [
      ["owner", await runFor("full-access", "matrix-owner")],
      ["limited", await runFor("approval-required", "matrix-limited")],
    ];
    for (const [label, grant] of Object.entries(grants)) {
      const { client, id } = await connect(grant, label);
      if (label === "auto" || label === "supervised")
        await host.store.database
          .updateTable("agentConnections")
          .set({ accessMode: label === "auto" ? "auto" : "approval-required" })
          .where("id", "=", id)
          .execute();
      sessions.push([label, client, grant]);
      if (label === "tasks" || label === "everything") {
        const key = label + "-lineage";
        const threadId = await task(key, "full-access");
        await host.store.database
          .updateTable("threads")
          .set({ originConnectionId: id } as never)
          .where("id", "=", threadId)
          .execute();
        const run = await dispatchCallerRun(host, machine, { key, title: key, threadId });
        sessions.push([
          key,
          await mcp(new URL(hostInternalRoutePaths.mcp, host.origin), run.toolsToken),
          grant,
        ]);
      }
    }
    for (const [label, client, grant] of sessions) {
      const offered = new Set((await client.listTools()).tools.map((tool) => tool.name));
      const lookup = async (args: Record<string, unknown>) =>
        (await call(client, "opensteer_commands", args)).structuredContent;
      const send = async (command: object) =>
        (await call(client, "opensteer_command", { command, onPending: "return" }))
          .structuredContent;
      expect.soft(await lookup({}), label).toHaveProperty("families");
      expect
        .soft(await lookup({ family: "__proto__" }), label)
        .toMatchObject({ error: { code: "invalid_input" } });
      const selected = grant?.scope === "selected";
      const family = await lookup({ family: "home" });
      const query = await lookup({ query: "Use this interface" });
      for (const result of [query, family]) {
        expect.soft(JSON.stringify(result), label).toBeDefined();
        expect.soft(JSON.stringify(result).includes("ui.activate"), label).toBe(!selected);
      }
      for (const type of [
        "constructor",
        "connection.authorize",
        ...(selected
          ? ["integration.computer.setup.respond", "ui.activate", "ui.publish", "thread.start"]
          : []),
      ]) {
        const refusal = await lookup({ type });
        expect
          .soft(namesUnofferedTool(JSON.stringify(refusal), offered), label + " " + type)
          .toBe(false);
        expect.soft(refusal, label + " " + type).toMatchObject({
          error: { code: type === "constructor" ? "invalid_input" : "access_denied" },
        });
        expect.soft(await send({ type, malformed: true }), label + " " + type).toEqual(refusal);
      }
      const connection = grant && !label.endsWith("-lineage");
      const answers = [
        "browser.sign-in.respond",
        "browser.password-sign-in.respond",
        ...(!selected ? ["integration.computer.setup.respond" as const] : []),
        ...(connection ? ["request.respond" as const] : []),
      ] as const;
      for (const type of answers) {
        const key = label + " " + type;
        const found = await lookup({ type });
        expect.soft(found, key).toMatchObject({
          type,
          title: expect.stringMatching(/\S/u),
          answer: type === "request.respond" ? "now or ask" : "ask",
          input: expect.any(Object),
        });
        expect.soft(namesUnofferedTool(JSON.stringify(found), offered), key).toBe(false);
        for (const list of [
          await lookup({ family: commandTable[type].family }),
          await lookup({ query: type }),
        ]) {
          expect.soft(list, key).toHaveProperty("commands");
          expect.soft(list?.commands, key).not.toContainEqual(expect.objectContaining({ type }));
        }
        expect
          .soft(await send({ type, malformed: true }), key)
          .toMatchObject({ error: { code: "invalid_input" } });
      }
      if (!grant) {
        const missing = await call(client, "opensteer_task_read", { taskId: createId("thread") });
        expect.soft(missing.structuredContent, label + " missing task").toEqual({
          error: {
            code: "not_found",
            next: null,
            message: "Task is unavailable",
          },
        });
      }
      if (privateRequest && label === "tasks") {
        const type = "browser.password-sign-in.respond";
        const decline = (requestId: string) =>
          send({ type, requestId, decision: { kind: "decline" } });
        const denied = await decline(privateRequest);
        expect
          .soft(denied, label)
          .toEqual({ error: { code: "not_found", message: hiddenTargetMessage, next: null } });
        expect
          .soft(JSON.stringify(denied), label)
          .toEqual(JSON.stringify(await decline(createId("request"))));
        expect
          .soft(await host.store.requests.get(privateRequest as never))
          .toMatchObject({ status: "pending" });
      }
      if (selected) {
        expect
          .soft(
            await send({
              type: "ui.activate",
              platform: "web",
              buildId: null,
              expectedActiveBuildId: "uib_00000000-0000-4000-8000-000000000001",
            }),
            label,
          )
          .toEqual(await lookup({ type: "ui.activate" }));
      }
      if (label === "supervised" || label === "auto") {
        const command = rename("Review " + label).command;
        const first = await send(command);
        privateRequest = first?.requestId as string;
        expect.soft(first, label).toMatchObject({ status: "pending", waitingFor: "approval" });
        expect.soft((await send(command))?.requestId, label).toEqual(first?.requestId);
      }
      for (const area of stateAreas) {
        const result = await call(client, "opensteer_state", { area });
        const expected = !grant || connectionStateAreas(grant).includes(area);
        expect
          .soft(result.structuredContent, label + " " + area)
          .toMatchObject(expected ? { area } : { error: { code: "access_denied" } });
      }
      const compare = async (
        name: string,
        existing: string,
        missing: string,
        args: (id: string) => object,
      ) => {
        const read = (id: string) => call(client, name, { ...args(id) });
        const actual = await read(existing);
        expect
          .soft(JSON.stringify(actual), label + " " + name)
          .toEqual(JSON.stringify(await read(missing)));
        expect.soft(actual.structuredContent, label + " " + name).toEqual({
          error: {
            code: "not_found",
            next: null,
            message: hiddenTargetMessage,
          },
        });
      };
      if (selected && privateRequest)
        await compare(
          "opensteer_request_read",
          privateRequest,
          createId("request"),
          (requestId) => ({ requestId }),
        );
      if (label === "tasks" || label === "tasks-lineage") {
        await compare(
          "opensteer_automation_read",
          automation.trigger.id,
          createId("trigger"),
          (automationId) => ({ automationId }),
        );
        await compare("opensteer_task_read", privateTask, createId("thread"), (taskId) => ({
          taskId,
        }));
      }
      if (label === "computer")
        await compare("computer_use", privateDevice, createId("device"), (computerId) => ({
          computerId,
          app: "Notes",
          code: "print(await apps())",
        }));
      if (label === "plugin")
        await compare("plugin_resources", privatePlugin, "app_" + randomUUID(), (pluginId) => ({
          pluginId,
          resource: "schedules",
        }));
      const wider = { grant: { scope: "everything" }, accessMode: "full-access" };
      if (label === "plugin")
        await compare("opensteer_command", privatePlugin, "app_" + randomUUID(), (pluginId) => ({
          command: { type: "plugins.connection.set", pluginId, connection: wider },
        }));
      if (label === "limited") {
        for (const command of [
          { type: "plugins.connection.set", pluginId: privatePlugin, connection: wider },
          {
            type: "plugins.publish",
            name: "Matrix",
            parts: { pages: { path: "matrix" } },
            connection: wider,
          },
        ]) {
          expect.soft(await send(command), command.type).toMatchObject({
            error: {
              code: "access_denied",
              message: expect.stringContaining("higher access mode"),
            },
          });
        }
      }
      if (label === "browser") {
        const discover = await call(client, "discover", {});
        expect.soft(JSON.stringify(discover)).not.toContain(hidden.name);
        await compare("discover", hidden.id, createId("browserProfile"), (id) => ({ id }));
        await compare("browser_use", hidden.id, createId("browserProfile"), (profileId) => ({
          profileId,
          code: "print(await pages())",
        }));
        await compare("browser_connect", hidden.id, createId("browserProfile"), (profileId) => ({
          profileId,
        }));
        await compare("opensteer_command", hidden.id, createId("browserProfile"), (profileId) => ({
          command: { type: "browser.profile.rename", profileId, name: "New" },
        }));
        await compare("opensteer_command", tab, createId("tab"), (tabId) => ({
          command: { type: "tab.close", tabIds: [tabId] },
        }));
        for (const name of ["saved_login_request", "card_request"])
          await compare(name, tab, createId("tab"), (tabId) => ({
            tabId,
            site: "example.test",
            reason: "Check access",
          }));
      }
    }
  } finally {
    for (const step of close) await step().catch(() => undefined);
  }
}, 120_000);
