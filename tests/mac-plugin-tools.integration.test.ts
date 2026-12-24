import type { LocalMcpTool } from "../packages/integration-core/src/index.js";
import { ServerMcp } from "../apps/host/src/plugins/parts/server-mcp.js";
import { AgentWorkService } from "../apps/host/src/agent-work/agent-work-service.js";
import { connectAgent } from "../apps/host/src/runtime/connected-agent.test-support.js";
import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { withTimeout } from "@opensteer/shared/withTimeout";
import { TriggerStore } from "../packages/database/src/index.js";
import { EngineHome } from "../apps/host/src/plugins/plugin-publish.test-support.js";

import type { AgentCaller } from "../apps/host/src/mcp/agent-caller.js";
import { chooseAccess } from "../apps/host/src/mcp/device-things.test-support.js";
import type { ThreadId } from "../packages/core/src/index.js";
import {
  hostInternalRoutePaths,
  type TriggerExecutionContext,
} from "../packages/protocol/src/index.js";
import { pluginFixtureFiles, pluginFixtureRegistry } from "../scripts/plugin-engine/fixture.js";
import { testRpcData } from "../apps/host/src/server/test-host-api-request.js";
import {
  integrationGateway,
  pluginCall,
  pluginPath,
} from "../apps/host/src/runtime/computer-apps.test-support.js";
import {
  connectPluginMac,
  MacAppRefusal,
} from "../apps/host/src/runtime/plugin-mac.test-support.js";
import {
  connectCallerMachine,
  createMachineAccessDatabase,
  dispatchCallerRun,
  resetMachineAccessDatabase,
  startMachineAccessWireHost,
  waitForCondition,
  waitForMessage,
  type CallerMachine,
} from "../apps/host/src/runtime/machine-access-protocol.test-support.js";

const baseDatabaseUrl = process.env.OPENSTEER_TEST_DATABASE_URL;
// Needs the PostgreSQL that `pnpm test:integration` provides.
const integration = baseDatabaseUrl ? describe : describe.skip;
let database: Awaited<ReturnType<typeof createMachineAccessDatabase>> | undefined;
let databaseUrl = "postgres://unconfigured";
let registry: Awaited<ReturnType<typeof pluginFixtureRegistry>>;
const tool = (name: string, readOnly: boolean, properties: object = {}): LocalMcpTool => ({
  name,
  title: name,
  description: `${name} in Reminders.`,
  inputSchema: { type: "object", properties },
  annotations: { readOnlyHint: readOnly },
});
const reminderTools = [
  tool("list_reminders", true),
  tool("create_reminder", false, { title: { type: "string" } }),
];

integration("a Mac's plugins as tools", () => {
  beforeAll(async () => {
    database = await createMachineAccessDatabase(baseDatabaseUrl ?? "");
    databaseUrl = database.url;
    registry = await pluginFixtureRegistry(undefined, pluginFixtureFiles(1));
  }, 120_000);
  afterAll(async () => {
    await registry?.close();
    await database?.drop();
  }, 120_000);
  beforeEach(async () => resetMachineAccessDatabase(databaseUrl));
  const closers: (() => Promise<void>)[] = [];
  afterEach(async () => {
    for (const close of closers.splice(0)) await close().catch(() => undefined);
  }, 60_000);

  async function start() {
    const host = await startMachineAccessWireHost(databaseUrl, {
      remoteAccess: true,
      manualRunner: true,
      pluginCatalog: { url: `${registry.origin}/catalog` },
      pluginEngine: {
        npmRegistry: registry.origin,
        selfOrigin: { origin: "https://api.fixture.invalid", address: registry.address },
      },
    });
    closers.unshift(() => host.close());
    const caller = await connectCallerMachine(host, {
      name: "Caller",
      token: host.hostingRunnerEnrollmentToken,
      triggerPrograms: true,
    });
    closers.unshift(() => caller.close());
    const mac = await connectPluginMac(host);
    closers.unshift(() => mac.close());
    const calendar = await mac.install();
    const reminders = await mac.install({ name: "Reminders", tools: reminderTools });
    const setRule = async (
      pluginId: string,
      rule: "allow" | "ask" | "refuse",
      tools: "all" | "readOnly" = "all",
    ) =>
      expect(
        await testRpcData(
          host.origin,
          "commands.dispatch",
          {
            type: "access.set",
            idempotencyKey: randomUUID(),
            change: {
              kind: "plugin",
              pluginId,
              source: { kind: "device", deviceId: mac.deviceId },
              rule,
              tools: { kind: tools },
            },
          },
          { headers: host.ownerHeaders },
        ),
      ).toMatchObject({ outcome: "saved", decision: rule });
    await setRule(calendar.pluginId, "allow", "readOnly");
    await setRule(reminders.pluginId, "allow");
    const run = await dispatchCallerRun(host, caller, { key: "mac-plugins", title: "Plan" });
    closers.unshift(() => run.complete());
    const gateway = await integrationGateway(run.integrationTools);
    closers.unshift(() => gateway.close());
    return { host, caller, mac, gateway, calendar, reminders, run, setRule };
  }

  async function pendingAccess(host: Awaited<ReturnType<typeof start>>["host"]) {
    const waiting = async () =>
      (await host.store.requests.waitingOnUserPage({ userId: host.ownerId, limit: 10 })).requests
        .map((r) => r.request)
        .filter((r) => r.command?.fromCall);
    await waitForCondition(async () => (await waiting()).length > 0);
    const requests = await waiting();
    expect(requests).toHaveLength(1);
    return requests[0]!;
  }
  it.each(["cancelPlugin", "stopRun"] as const)(
    "drains an in-flight Home call on %s",
    async (stop) => {
      const { host, gateway, calendar } = await start();
      const path = await pluginPath(gateway, "list events", "list_events");
      const entered = Promise.withResolvers<AbortSignal>();
      const transport = vi.spyOn(ServerMcp.prototype, "call").mockImplementationOnce(
        async ({ signal }) =>
          new Promise((_, reject) => {
            signal!.addEventListener("abort", () => reject(signal!.reason), { once: true });
            entered.resolve(signal!);
          }),
      );
      try {
        const work = pluginCall(gateway, path, { from: "today" });
        const signal = await Promise.race([
          entered.promise,
          work.then((result) => {
            throw new Error(JSON.stringify(result.raw));
          }),
        ]);
        const database = host.store.database;
        const row = await database
          .selectFrom("pluginExecutions")
          .select(["id", "runId", "engineProcess", "engineUnsent"])
          .where("state", "=", "running")
          .executeTakeFirstOrThrow();
        expect(row).toMatchObject({ engineProcess: null, engineUnsent: null });
        if (stop === "cancelPlugin")
          await host.runtime.pluginRequests.cancelPlugin(host.ownerId, calendar.pluginId);
        else await host.runtime.pluginRequests.stopRun(row.runId!);
        await work;
        expect(signal.aborted).toBe(true);
        await waitForCondition(async () => {
          const record = await database
            .selectFrom("pluginExecutions")
            .select(["state", "terminalEvidenceAt"])
            .where("id", "=", row.id)
            .executeTakeFirstOrThrow();
          return (
            record.state === (stop === "stopRun" ? "cancelled" : "interrupted") &&
            record.terminalEvidenceAt !== null
          );
        });
      } finally {
        transport.mockRestore();
      }
    },
  );

  it.each(["the person refuses the plugin", "the task starts asking first"] as const)(
    "sends nothing when %s between a write's admission and its handoff",
    async (change) => {
      const { host, mac, gateway, run, reminders } = await start();
      const path = await pluginPath(gateway, "create reminder", "create_reminder");
      const entered = Promise.withResolvers<void>();
      const released = Promise.withResolvers<void>();
      const original = ServerMcp.prototype.call;
      const send = vi.spyOn(ServerMcp.prototype, "call").mockImplementationOnce(async function (
        this: ServerMcp,
        input,
      ) {
        entered.resolve();
        await withTimeout(released.promise, 10_000, {
          timeoutError: () => new Error("The call was not released"),
        });
        return original.call(this, input);
      });
      const pending = gateway.callRaw("plugin_call", {
        calls: { path, input: { title: "Must not be sent" } },
      });
      void pending.catch(() => undefined);
      try {
        await withTimeout(entered.promise, 10_000, {
          timeoutError: () => new Error("The call did not reach the server part"),
        });
        // Saved, and nothing told yet: Settings then ends every running call of the plugin, too
        // early to know what one did. A call that comes to its handoff first reads the rule itself.
        if (change === "the person refuses the plugin")
          await chooseAccess(host.store.database, host.ownerId, {
            kind: "plugin",
            pluginId: reminders.pluginId,
            source: { kind: "device", deviceId: mac.deviceId },
            rule: "refuse",
          });
        else
          await host.store.updateThreadAccessMode({
            threadId: run.threadId,
            requestedBy: host.ownerId,
            accessMode: "approval-required",
          });
        released.resolve();
        const reply = await withTimeout(
          pending.catch(() => undefined),
          10_000,
          { timeoutError: () => new Error("The refused call did not end") },
        );
        if (change === "the person refuses the plugin")
          expect(reply).toMatchObject({
            isError: true,
            structuredContent: { error: { access: { because: "rule", tool: "create_reminder" } } },
          });
        expect(mac.calls).toEqual([]);
      } finally {
        released.resolve();
        send.mockRestore();
        await pending.catch(() => undefined);
      }
    },
  );

  it.each(["approval-required", "auto-accept-edits"] as const)(
    "holds the resolved Reminders call for one decision in %s",
    async (accessMode) => {
      const { host, caller, mac, run } = await start();
      await run.complete();
      await host.store.updateThreadAccessMode({
        threadId: run.threadId,
        requestedBy: host.ownerId,
        accessMode,
      });
      const task = await dispatchCallerRun(host, caller, {
        threadId: run.threadId,
        key: `review-${accessMode}`,
        title: "Reminders",
      });
      closers.unshift(() => task.complete());
      const gateway = await integrationGateway(task.integrationTools);
      closers.unshift(() => gateway.close());
      const path = await pluginPath(gateway, "create_reminder", "create_reminder");
      const pending = () =>
        host.store.database
          .selectFrom("requests")
          .select("id")
          .where("originatingThreadId", "=", run.threadId)
          .where("kind", "=", "plugin.approval")
          .where("status", "=", "pending")
          .execute();
      for (const optionId of ["decline", "accept"] as const) {
        const before = mac.calls.length;
        const work = pluginCall(gateway, path, { title: "Pick up a book" });
        await Promise.race([
          waitForCondition(async () => (await pending()).length > 0),
          work.then((result) => {
            throw new Error(JSON.stringify(result.raw));
          }),
        ]);
        const requests = await pending();
        expect(requests).toHaveLength(1);
        expect(mac.calls).toHaveLength(before);
        const requestId = requests[0]!.id;
        // Restarting only the sandbox must leave Home's parked call and approval intact.
        await host.runtime.pluginRequests.recover();
        expect(
          await host.store.database
            .selectFrom("pluginExecutions")
            .select(["state", "engineProcess", "engineUnsent", "contactLostAt"])
            .where("requestId", "=", requestId)
            .executeTakeFirstOrThrow(),
        ).toEqual({
          state: "waiting",
          engineProcess: null,
          engineUnsent: null,
          contactLostAt: null,
        });
        await testRpcData(
          host.origin,
          "commands.dispatch",
          {
            type: "request.respond",
            idempotencyKey: randomUUID(),
            requestId,
            expectedRevision: (await host.store.requests.revision(requestId))!,
            response: { kind: "choice", optionId },
          },
          { headers: host.ownerHeaders },
        );
        const result = await work;
        expect(mac.calls).toHaveLength(before + Number(optionId === "accept"));
        if (optionId === "decline") expect(JSON.stringify(result.raw)).toContain("declined");
        expect(await pending()).toHaveLength(0);
      }
    },
    60000,
  );

  it("asks before a plugin set to Ask first is used, then for what macOS keeps from it, and runs the call", async () => {
    const { host, mac, gateway, reminders, run, setRule } = await start();
    const path = await pluginPath(gateway, "list reminders", "list_reminders");
    mac.script.call = () => ({ reminders: [] });
    await setRule(reminders.pluginId, "ask");
    const pending = pluginCall(gateway, path, {});
    const request = await pendingAccess(host);
    expect(request.command?.command).toMatchObject({
      type: "access.set",
      change: {
        kind: "plugin",
        pluginId: reminders.pluginId,
        source: { kind: "device", deviceId: mac.deviceId },
        rule: "allow",
      },
    });
    expect(mac.calls).toEqual([]);
    await setRule(reminders.pluginId, "allow");
    expect((await pending).value).toEqual({ reminders: [] });
    expect(mac.calls).toHaveLength(1);

    // macOS has not let the app read reminders: the call asks in its task, by the plugin and the
    // Mac, and waits there for the person to allow it on that Mac.
    const off = () => {
      throw new MacAppRefusal(
        "permission-required",
        "Allow Opensteer Reminders under Privacy & Security, Reminders, on this Mac.",
        "reminders",
      );
    };
    mac.script.call = off;
    const waiting = pluginCall(gateway, path, {});
    const needed = async () =>
      (
        await host.store.requests.waitingOnUserPage({ userId: host.ownerId, limit: 10 })
      ).requests.map(({ request: { id, originatingThreadId, presentation, settlement } }) => ({
        id,
        originatingThreadId,
        title: presentation?.title,
        settlement,
      }));
    await waitForCondition(async () => (await needed()).length > 0);
    const plugin = { bundleId: "com.opensteer.plugin.reminders", name: "Opensteer Calendar" };
    expect(await needed()).toMatchObject([
      {
        originatingThreadId: run.threadId,
        title: `${plugin.name.replace("Opensteer ", "")} is off on Studio Mac`,
        settlement: {
          deviceId: mac.deviceId,
          needs: [{ kind: "os-permission", permission: "reminders", plugin }],
        },
      },
    ]);
    mac.script.call = () => ({ reminders: [{ title: "Milk" }] });
    mac.reportFacts({
      permissions: {},
      plugins: { [plugin.bundleId]: { reminders: "granted" } },
    });
    expect((await waiting).value).toEqual({ reminders: [{ title: "Milk" }] });
    expect(await needed()).toEqual([]);
    // Refused, then sent once more to the app as it started again.
    expect(mac.calls).toHaveLength(3);
    expect(mac.openedApps).toEqual([plugin.bundleId, plugin.bundleId]);
  });

  /** A connected agent whose work the Mac updates the app under, between its admission and its call. */
  async function agentDuringUpdates(how: "plugin_call" | "plugin_execute") {
    const { host, mac, reminders } = await start();
    const agent = await connectAgent(host, { scope: "everything" });
    closers.unshift(() => agent.close());
    const { items } = (await agent.call("discover", {})).structuredContent as {
      items: { id: string; name: string }[];
    };
    const namespace = items.find(({ name }) => name === "Reminders")!.id;
    mac.script.call = ({ name }) => ({ did: name });
    let build = 1;
    /** The Mac takes another version over once the agent's work was admitted, before it is done. */
    const during = async (tools: LocalMcpTool[], name: string) => {
      const run = AgentWorkService.prototype.run;
      const updated = vi
        .spyOn(AgentWorkService.prototype, "run")
        .mockImplementationOnce(async function (this: AgentWorkService, operation) {
          build += 1;
          await mac.install({
            name: "Reminders",
            tools,
            pluginId: reminders.pluginId,
            build,
          });
          await mac.takeOver(reminders.pluginId);
          return (await run.call(this, operation)) as never;
        });
      const path = `${namespace}.${name}`;
      const before = mac.calls.length;
      try {
        const reply = await agent.call(
          how,
          how === "plugin_call"
            ? { calls: { path, input: {} } }
            : { namespace, code: `return await ${path}({});` },
        );
        expect(updated).toHaveBeenCalled();
        const sent = mac.calls.slice(before).map((call) => call.name);
        return { sent, told: JSON.stringify(reply) };
      } finally {
        updated.mockRestore();
      }
    };
    // A read and a change of tools that are as they were, beside one that is new.
    const more = [...reminderTools, tool("find_reminders", true)];
    return { agent, mac, namespace, during, more };
  }

  it.each(["plugin_call", "plugin_execute"] as const)(
    "carries a connected agent's %s over an update of the app that left its tool as it was",
    async (how) => {
      const { during, more } = await agentDuringUpdates(how);
      for (const name of ["list_reminders", "create_reminder"]) {
        const { sent, told } = await during(more, name);
        expect(sent, told).toEqual([name]);
        expect(told).toContain(name);
        expect(told).not.toContain("is unavailable");
      }
    },
  );

  it.each(["plugin_call", "plugin_execute"] as const)(
    "refuses a connected agent's %s in words where an update of the app changed its tool",
    async (how) => {
      const { agent, mac, namespace, during, more } = await agentDuringUpdates(how);
      const changed = more.map((entry) => ({ ...entry, description: `${entry.description} New.` }));
      const { sent, told } = await during(changed, "create_reminder");
      expect(sent).toEqual([]);
      expect(told).toContain("This local tool was removed or changed.");
      // Told of it as it is now, the agent goes on.
      const again = await agent.call("plugin_call", {
        calls: { path: `${namespace}.create_reminder`, input: {} },
      });
      expect(again.structuredContent, JSON.stringify(again)).toMatchObject({ status: "completed" });
      expect(mac.calls.at(-1)).toMatchObject({ name: "create_reminder" });
    },
  );

  it("opens an app that never said what macOS allows it when its Mac connects, before any agent calls", async () => {
    const { mac } = await start();
    expect(mac.openedApps).toEqual([]);
    const looked = mac.looks();
    // Its Opensteer was updated, or started again.
    await mac.disconnectStream();
    await mac.reconnect();
    await waitForCondition(async () => mac.openedApps.length === 2 && mac.looks() > looked);
    expect(mac.openedApps.toSorted()).toEqual([
      "com.opensteer.plugin.calendar",
      "com.opensteer.plugin.reminders",
    ]);
    expect(mac.calls).toEqual([]);
  });

  it("finds, describes and calls a Mac's tools, mixes them with a cloud plugin, and refuses what its rules do not allow", async () => {
    const { host, mac, gateway, calendar, reminders, setRule: setMacRule } = await start();
    const owner = { caller: "personal", mode: "automatic" as const };
    const installed = await host.runtime.plugins!.install(
      {
        kind: "files",
        name: "Fixture",
        files: pluginFixtureFiles(1),
        // The engine is called directly, so the version is reserved here as the publisher does.
        publication: await new EngineHome(host.store.database, host.ownerId).publication("Fixture"),
      },
      owner,
    );
    expect(installed.status).toBe("installed");

    // Found by search, described, and called on the Mac that holds it.
    const listEvents = await pluginPath(gateway, "list events", "list_events");
    const calendarNamespace = /^tools\["([^"]+)"\]/u.exec(listEvents)![1]!;
    expect(calendarNamespace).toMatch(/^local-calendar-/u);
    const described = await gateway.call("plugin_describe", { paths: [listEvents] });
    expect(JSON.stringify(described)).toContain("from?: string");
    const page = { events: [{ id: "E1" }] };
    mac.script.call = () => page;
    expect((await pluginCall(gateway, listEvents, { from: "today" })).value).toEqual(page);
    expect(mac.calls.at(-1)).toEqual({ name: "list_events", arguments: { from: "today" } });

    const batch = await gateway.call("plugin_call", {
      calls: [
        { path: listEvents, input: { from: "today" } },
        { path: "tools.fixture.read", input: { amount: 2 } },
      ],
    });
    expect(batch).toMatchObject({
      status: "completed",
      result: {
        execution: {
          ok: true,
          value: [
            { path: listEvents, ok: true, value: page },
            { path: "tools.fixture.read", ok: true, value: 3 },
          ],
        },
      },
    });

    // One program mixes the Mac's tool with a cloud plugin's tool.
    const mixed = await gateway.call("plugin_execute", {
      code: `const events = await ${listEvents}({ from: "today" });
return { events, cloud: await tools.fixture.read({ amount: 2 }) };`,
    });
    expect(mixed, JSON.stringify(mixed)).toMatchObject({
      status: "completed",
      result: { execution: { ok: true, value: { events: page, cloud: 3 } } },
    });

    // The plugin's rule, saved from Settings, holds the very next call.
    const headers = { headers: host.ownerHeaders };
    const fixtureRule = async () =>
      (await testRpcData(host.origin, "access.get", {}, headers)).plugins.find(
        ({ name }) => name === "Fixture",
      )!;
    const readFixture = async () =>
      JSON.stringify(
        await gateway.callRaw("plugin_call", {
          calls: { path: "tools.fixture.read", input: { amount: 2 } },
        }),
      );
    const setRule = async (decision: "allow" | "ask" | "refuse", expectedRevision: string) => {
      const { pluginId } = await fixtureRule();
      const command = {
        type: "access.set" as const,
        idempotencyKey: randomUUID(),
        expectedRevision,
        change: {
          kind: "plugin" as const,
          pluginId,
          source: { kind: "plugin" as const },
          rule: decision,
        },
      };
      const saved = await testRpcData(host.origin, "commands.dispatch", command, headers);
      // A replay answers the same and does nothing again.
      expect(await testRpcData(host.origin, "commands.dispatch", command, headers)).toEqual(saved);
      return saved;
    };

    const firstRule = await fixtureRule();
    expect(firstRule).toMatchObject({ sources: [{ decision: "allow" }] });
    expect(await readFixture()).toContain('"value":3');

    expect(await setRule("ask", firstRule.revision)).toMatchObject({
      outcome: "saved",
      decision: "ask",
    });
    expect((await fixtureRule()).sources).toMatchObject([{ decision: "ask", own: "ask" }]);
    const waiting = readFixture();
    const request = await pendingAccess(host);
    expect(request.command?.command).toMatchObject({
      type: "access.set",
      change: {
        kind: "plugin",
        pluginId: firstRule.pluginId,
        source: { kind: "plugin" },
        rule: "allow",
      },
    });
    expect(await setRule("allow", (await fixtureRule()).revision)).toMatchObject({
      decision: "allow",
    });
    expect(await waiting).toContain('"value":3');
    expect(await setRule("allow", firstRule.revision)).toMatchObject({ outcome: "conflict" });

    expect(await setRule("refuse", (await fixtureRule()).revision)).toMatchObject({
      decision: "refuse",
    });
    expect(await readFixture()).not.toContain('"value":3');
    expect(await setRule("allow", (await fixtureRule()).revision)).toMatchObject({
      decision: "allow",
    });
    expect(await readFixture()).toContain('"value":3');

    // The person allows Calendar for reading only: a change is refused before it reaches the Mac.
    const createEvent = await pluginPath(gateway, "create event", "create_event");
    const discovery = await gateway.call("plugin_search", { namespace: calendarNamespace });
    expect(
      (discovery.items as { path: string; blocked?: unknown }[]).find(
        (item) => item.path === listEvents,
      ),
    ).not.toHaveProperty("blocked");
    expect(
      (discovery.items as { path: string; blocked?: unknown }[]).find(
        (item) => item.path === createEvent,
      ),
    ).toMatchObject({ blocked: { code: "access_denied" } });
    let sent = mac.calls.length;
    const readOnly = await pluginCall(gateway, createEvent, { title: "Dentist" });
    expect(readOnly.raw).toMatchObject({
      isError: true,
      structuredContent: {
        error: {
          code: "access_denied",
          access: {
            target: {
              kind: "plugin",
              pluginId: calendar.pluginId,
              source: { kind: "device", deviceId: mac.deviceId },
            },
            because: "tools",
            tool: "create_event",
          },
        },
      },
    });
    expect(mac.calls).toHaveLength(sent);
    // A program finds the same marker in its own search and describe, and its refused call
    // fails with the Host's code.
    const inProgram = await gateway.call("plugin_execute", {
      code: `const found = await tools.search({ namespace: ${JSON.stringify(calendarNamespace)} });
const described = await tools.search.describe({ paths: [${JSON.stringify(createEvent)}] });
let refused = null;
try { await ${createEvent}({ title: "Dentist" }); }
catch (error) { refused = JSON.parse(error.message); }
return { found, described, refused };`,
    });
    const program = (
      inProgram as {
        result: {
          execution: {
            value: {
              found: { items: { path: string; blocked?: unknown }[] };
              described: { items: { path: string; blocked?: unknown }[] };
              refused: unknown;
            };
          };
        };
      }
    ).result.execution.value;
    const blockedWrite = { code: "access_denied" };
    expect(program.found.items.find(({ path }) => path === createEvent)).toMatchObject({
      blocked: blockedWrite,
    });
    expect(program.found.items.find(({ path }) => path === listEvents)).not.toHaveProperty(
      "blocked",
    );
    expect(program.described.items).toMatchObject([{ path: createEvent, blocked: blockedWrite }]);
    expect(program.refused).toMatchObject({ code: "access_denied" });
    expect(mac.calls).toHaveLength(sent);

    // The person sees both in Plugins, each where it is with its rule there.
    const installedHere = async () =>
      (
        await testRpcData(
          host.origin,
          "plugins.installed.list",
          { deviceId: mac.deviceId },
          headers,
        )
      ).plugins!;
    const listed = await installedHere();
    expect(listed.map(({ name }) => name).sort()).toEqual(["Calendar", "Reminders"]);
    expect(listed.find(({ id }) => id === calendar.pluginId)).toMatchObject({
      server: {
        kind: "app",
        platforms: ["macos"],
        installations: [{ deviceId: mac.deviceId }],
      },
    });

    // Refused, nothing of it runs, in a call or a program.
    const createReminder = await pluginPath(gateway, "create reminder", "create_reminder");
    await setMacRule(reminders.pluginId, "refuse");
    expect((await pluginCall(gateway, createReminder, { title: "Renew" })).raw).toMatchObject({
      isError: true,
      structuredContent: { error: { access: { because: "rule", tool: "create_reminder" } } },
    });
    expect(
      await gateway.call("plugin_execute", {
        code: `try { return await ${createReminder}({ title: "Renew passport" }); } catch { return "refused"; }`,
      }),
    ).not.toMatchObject({ result: { execution: { value: { ok: true } } } });
    expect(mac.calls).toHaveLength(sent);
    await setMacRule(reminders.pluginId, "allow");

    // An argument it cannot do without is named, and the agent is told to call again with it.
    mac.script.call = () => {
      throw new MacAppRefusal("invalid-arguments", "title is required.");
    };
    expect(
      (await pluginCall(gateway, createReminder, { title: "Renew passport" })).raw,
    ).toMatchObject({
      isError: true,
      structuredContent: {
        error: {
          code: "invalid_input",
          message: "title is required.",
          next: "Nothing changed. Correct the arguments and call it again.",
        },
      },
    });

    // A change the app cannot vouch for is an unknown outcome, sent once and never again.
    mac.script.call = () => {
      throw new MacAppRefusal("outcome-unknown", "Reminders may have saved this.");
    };
    sent = mac.calls.length;
    const lost = await pluginCall(gateway, createReminder, { title: "Renew passport" });
    expect(lost.raw).toMatchObject({
      isError: true,
      structuredContent: {
        error: {
          code: "outcome_unknown",
          next: "Check current state before repeating the write.",
        },
      },
    });
    expect(mac.calls).toHaveLength(sent + 1);
    // The call itself is never recorded as completed, and keeps no result.
    expect(
      await host.store.database
        .selectFrom("pluginExecutions")
        .select(["state", "result"])
        .orderBy("createdAt", "desc")
        .limit(1)
        .execute(),
    ).toEqual([{ state: "interrupted", result: null }]);

    // Offline: its tools stay listed, the listing says what the call says, once on the plugin,
    // and nothing is rerouted.
    await mac.close();
    await waitForCondition(
      async () => (await host.store.runnerForAuthentication(mac.runnerId)) !== null,
    );
    sent = mac.calls.length;
    const offline = await pluginCall(gateway, listEvents, { from: "today" });
    expect(offline.raw, JSON.stringify(offline.raw)).toMatchObject({
      isError: true,
      structuredContent: { error: { code: "computer_offline" } },
    });
    const offlineError = (offline.raw.structuredContent as { error: object }).error;
    const offlineSearch = await gateway.call("plugin_search", { namespace: calendarNamespace });
    expect(offlineSearch).toMatchObject({
      items: expect.arrayContaining([expect.objectContaining({ path: listEvents })]),
      namespaces: [expect.objectContaining({ blocked: offlineError })],
    });
    expect(mac.calls).toHaveLength(sent);
  }, 240_000);

  it("runs an allowed Mac tool for a Trigger with nobody there, and refuses one that asks first", async () => {
    const { host, mac, caller: hosting, gateway, run, calendar, setRule } = await start();
    const listEvents = await pluginPath(gateway, "list events", "list_events");
    const page = { events: [{ id: "E1" }] };
    mac.script.call = () => page;
    const { caller } = await triggerCaller(host, hosting, run.threadId);
    const execute = (operationKey: string) =>
      host.runtime.pluginTools!.handlers().plugin_execute!({
        caller,
        operationKey,
        input: { code: `return await ${listEvents}({ from: "today" });` },
      });
    expect(await execute("trigger-allowed")).toMatchObject({
      status: "completed",
      result: { execution: { ok: true, value: page } },
    });
    expect(mac.calls).toEqual([{ name: "list_events", arguments: { from: "today" } }]);

    await setRule(calendar.pluginId, "ask");
    const refused = await execute("trigger-asks").catch((error: unknown) => ({
      thrown: String(error),
    }));
    expect(refused, JSON.stringify(refused)).not.toMatchObject({
      result: { execution: { ok: true, value: page } },
    });
    expect(mac.calls).toHaveLength(1);
    // No question that a schedule could open again and again: it is told who can allow it.
    const told = JSON.stringify(refused);
    expect(told).toContain("nobody is there to ask while this program runs by itself");
    expect(told).toContain("The person can set it to Allow in Settings.");
    const { requests } = await host.store.requests.waitingOnUserPage({
      userId: host.ownerId,
      limit: 10,
    });
    expect(requests).toEqual([]);
  }, 240_000);
});

/**
 * A running Trigger occurrence of this person's, as its program calls tools.
 * The Host's own coordinator dispatches it to the hosting computer, which
 * accepts it; the test only plays that Runner's program.
 */
async function triggerCaller(
  host: Awaited<ReturnType<typeof startMachineAccessWireHost>>,
  hosting: CallerMachine,
  threadId: ThreadId,
) {
  const database = host.store.database;
  const anchor = (await host.store.getThreadForOwner(threadId, host.ownerId))!;
  const triggers = new TriggerStore(database);
  const created = await triggers.create({
    actorThreadId: null,
    anchorThreadId: anchor.id,
    createdBy: host.ownerId,
    idempotencyKey: randomUUID(),
    name: "Morning plan",
    source: {
      kind: "schedule",
      schedule: { kind: "cron", expression: "0 0 * * *", timezone: "UTC" },
    },
    script: { interpreter: null, text: "console.log('ok');" },
  });
  type TriggerExecute = {
    readonly type: string;
    readonly command?: {
      readonly type: string;
      readonly context?: TriggerExecutionContext;
    };
  };
  const dispatched = waitForMessage(hosting.primary.socket, (message) => {
    const { command } = message as TriggerExecute;
    return (
      message.type === "host.command" &&
      command?.type === "trigger.execute" &&
      command.context?.triggerId === created.trigger.id
    );
  }) as Promise<TriggerExecute>;
  const occurrence = await triggers.enqueueManual({
    actorThreadId: null,
    ownerId: host.ownerId,
    triggerId: created.trigger.id,
    idempotencyKey: randomUUID(),
  });
  const started = (await dispatched).command!.context!;
  const runnerId = hosting.runnerId;
  const runnerBootId = hosting.primary.bootId;
  const now = Math.floor(Date.now() / 1000);
  const caller = {
    kind: "program" as const,
    key: `trigger:${occurrence.id}`,
    userId: host.ownerId,
    accessMode: anchor.accessMode,
    anchor,
    program: {
      kind: "trigger" as const,
      aud: "opensteer-trigger-control" as const,
      exp: now + 3600,
      iat: now,
      iss: "opensteer-host" as const,
      jti: randomUUID(),
      environmentId: anchor.environmentId,
      executionGeneration: started.executionGeneration,
      occurrenceId: occurrence.id,
      requestedBy: host.ownerId,
      runnerBootId,
      runnerId,
      threadId: anchor.id,
    },
  } satisfies AgentCaller;
  return {
    caller,
    mcp: { token: started.mcp.token, url: new URL(hostInternalRoutePaths.mcp, host.origin).href },
  };
}
