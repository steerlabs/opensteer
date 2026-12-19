import { BuiltinMcp } from "../apps/host/src/plugins/parts/builtin-mcp.js";
import { localNamespace } from "../apps/host/src/plugins/provider-names.js";
import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ComputerAppHub } from "../apps/host/src/computer-apps/computer-app-hub.js";
import { withTimeout } from "@opensteer/shared/withTimeout";
import { ComputerUseBridgeError } from "../apps/runner/src/index.js";
import { CommandRequestStore, TriggerStore } from "../packages/database/src/index.js";
import {
  EngineHome,
  seedServerPlugin,
} from "../apps/host/src/plugins/plugin-publish.test-support.js";
import { DeviceToolHandlers } from "../apps/host/src/mcp/handlers/devices.js";
import { AccessAsk } from "../apps/host/src/access/access-ask.js";
import { CommandRequestService } from "../apps/host/src/commands/requests.js";

import type { AgentCaller } from "../apps/host/src/mcp/agent-caller.js";
import {
  DeviceIdSchema,
  RequestIdSchema,
  type RequestId,
  type ThreadId,
} from "../packages/core/src/index.js";
import {
  hostInternalRoutePaths,
  type TriggerExecutionContext,
} from "../packages/protocol/src/index.js";
import { pluginFixtureFiles, pluginFixtureRegistry } from "../scripts/plugin-engine/fixture.js";
import { testRpcData } from "../apps/host/src/server/test-host-api-request.js";
import {
  connectComputerAppMachine,
  expectPluginSettingRefusal,
  integrationGateway,
  pluginCall,
  pluginPath,
  requestComputerAppSetup,
  scriptedHelper,
  setComputerApp,
} from "../apps/host/src/runtime/computer-apps.test-support.js";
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

integration("device data apps as plugin tools", () => {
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

  async function start(options: { readonly messages?: true } = {}) {
    const host = await startMachineAccessWireHost(databaseUrl, {
      remoteAccess: true,
      manualRunner: true,
      pluginEngine: {
        npmRegistry: registry.origin,
        catalogUrl: `${registry.origin}/catalog`,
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
    const helper = scriptedHelper();
    helper.grants.calendars = "granted";
    helper.grants.reminders = "granted";
    const computer = await connectComputerAppMachine(
      host,
      [
        helper.provider("apple-calendar"),
        helper.provider("apple-reminders"),
        ...(options.messages ? [helper.provider("apple-messages")] : []),
      ],
      { statusIntervalMs: 200 },
    );
    closers.unshift(() => computer.close());
    const calendarSetup = await requestComputerAppSetup(
      host,
      computer.runnerId,
      "read",
      "calendar-read",
      "apple-calendar",
    );
    const calendar = await setComputerApp(host, computer, calendarSetup, calendarSetup.id);
    const remindersSetup = await requestComputerAppSetup(
      host,
      computer.runnerId,
      "read-write",
      "reminders-write",
      "apple-reminders",
    );
    const reminders = await setComputerApp(host, computer, remindersSetup, remindersSetup.id);
    const run = await dispatchCallerRun(host, caller, { key: "device-plugins", title: "Plan" });
    closers.unshift(() => run.complete());
    const gateway = await integrationGateway(run.integrationTools);
    closers.unshift(() => gateway.close());
    return { host, helper, caller, computer, gateway, calendar, reminders, run };
  }

  async function pendingAccess(host: Awaited<ReturnType<typeof start>>["host"]) {
    const waiting = async () =>
      (await host.store.requests.waitingOnUserPage({ userId: host.ownerId, limit: 10 })).requests
        .map((r) => r.request)
        .filter((r) => r.command?.alsoCovers);
    await waitForCondition(async () => (await waiting()).length > 0);
    const requests = await waiting();
    expect(requests).toHaveLength(1);
    return requests[0]!;
  }
  it.each(["cancelPlugin", "stopRun"] as const)(
    "drains an in-flight Home call on %s",
    async (stop) => {
      const { host, gateway, calendar } = await start();
      const plugin = `app_device_${calendar.connection.id}`;
      const path = `tools["${localNamespace("calendar-studio-mac", plugin)}"].list_events`;
      const entered = Promise.withResolvers<AbortSignal>();
      const transport = vi.spyOn(host.runtime.devices, "callTool").mockImplementationOnce(
        async (_tool, _args, _caller, signal) =>
          new Promise((_, reject) => {
            signal!.addEventListener("abort", () => reject(signal!.reason), { once: true });
            entered.resolve(signal!);
          }),
      );
      try {
        const work = pluginCall(gateway, path, { start: "2026-10-01", end: "2026-10-02" });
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
          await host.runtime.pluginRequests.cancelPlugin(host.ownerId, plugin);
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

  it("refuses device plugin access revoked while waiting for Device admission", async () => {
    const { host, helper, gateway, calendar } = await start();
    const path = await pluginPath(gateway, "list_events", "list_events");
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const original = ComputerAppHub.prototype.withDeviceAdmission;
    const admission = vi
      .spyOn(ComputerAppHub.prototype, "withDeviceAdmission")
      .mockImplementationOnce(async function (this: ComputerAppHub, device, work) {
        entered.resolve();
        await withTimeout(release.promise, 10000, {
          timeoutError: () => new Error("Device admission was not released"),
        });
        return original.call(this, device, work);
      });
    const before = helper.invocations.length;
    let pending: ReturnType<typeof gateway.call> | undefined;
    try {
      pending = gateway.call("plugin_call", {
        calls: { path, input: { start: "2026-10-01", end: "2026-10-02" } },
      });
      void pending.catch(() => undefined);
      await withTimeout(entered.promise, 10000, {
        timeoutError: () => new Error("Device call did not enter admission"),
      });
      await testRpcData(
        host.origin,
        "commands.dispatch",
        {
          type: "plugins.access.set",
          idempotencyKey: randomUUID(),
          pluginId: `app_device_${calendar.connection.id}`,
          access: "off",
        },
        { headers: host.ownerHeaders },
      );
      release.resolve();
      expect(
        JSON.stringify(
          await withTimeout(pending, 10000, {
            timeoutError: () => new Error("Revoked device call did not end"),
          }),
        ),
      ).toMatch(/authority changed|unavailable/iu);
      expect(helper.invocations).toHaveLength(before);
    } finally {
      release.resolve();
      admission.mockRestore();
      if (pending)
        await withTimeout(
          pending.catch(() => undefined),
          10_000,
          {
            timeoutError: () => new Error("Device call did not drain after admission was released"),
          },
        );
    }
  });

  it.each(["approval-required", "auto-accept-edits"] as const)(
    "holds the resolved Reminders call for one decision in %s",
    async (accessMode) => {
      const { host, caller, helper, run } = await start();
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
        const before = helper.invocations.length;
        const work = pluginCall(gateway, path, { title: "Pick up a book" });
        await Promise.race([
          waitForCondition(async () => (await pending()).length > 0),
          work.then((result) => {
            throw new Error(JSON.stringify(result.raw));
          }),
        ]);
        const requests = await pending();
        expect(requests).toHaveLength(1);
        expect(helper.invocations).toHaveLength(before);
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
        expect(helper.invocations).toHaveLength(before + Number(optionId === "accept"));
        if (optionId === "decline") expect(JSON.stringify(result.raw)).toContain("declined");
        expect(await pending()).toHaveLength(0);
      }
    },
    60000,
  );

  it("refuses a write when task mode narrows before MCP handoff", async () => {
    const { host, helper, gateway, run } = await start();
    const path = await pluginPath(gateway, "create_reminder", "create_reminder");
    const entered = Promise.withResolvers<void>();
    const released = Promise.withResolvers<void>();
    const original = BuiltinMcp.prototype.call;
    const send = vi.spyOn(BuiltinMcp.prototype, "call").mockImplementationOnce(async function (
      this: BuiltinMcp,
      input,
    ) {
      entered.resolve();
      await withTimeout(released.promise, 10000, {
        timeoutError: () => new Error("Runner lookup was not released"),
      });
      return original.call(this, input);
    });
    const before = helper.invocations.length;
    const pending = gateway.call("plugin_call", {
      calls: { path, input: { title: "Must not be sent" } },
    });
    try {
      await withTimeout(entered.promise, 10000, {
        timeoutError: () => new Error("Call did not reach Runner lookup"),
      });
      await host.store.updateThreadAccessMode({
        threadId: run.threadId,
        requestedBy: host.ownerId,
        accessMode: "approval-required",
      });
      released.resolve();
      expect(JSON.stringify(await pending)).toMatch(/authority|unavailable/iu);
      expect(helper.invocations).toHaveLength(before);
    } finally {
      released.resolve();
      send.mockRestore();
      await pending;
    }
  });

  it("tells a Run each operation's own reason, never its task's read-only mode for a read", async () => {
    const { host, helper, caller, gateway, run } = await start({ messages: true });
    helper.grants.contacts = "granted";
    helper.grants["full-disk-access"] = "granted";
    helper.grants.automation = "granted";
    const queryMessages = await pluginPath(gateway, "query_messages", "query_messages");
    const listReminders = await pluginPath(gateway, "list_reminders", "list_reminders");
    // macOS no longer lets the helper read reminders: the Mac reports it within its interval.
    // Reminders is granted to this task for changes too, so its write operations are listed.
    helper.grants.reminders = "requestable";
    await waitForCondition(async () =>
      JSON.stringify(await gateway.call("plugin_search", { query: "list_reminders" })).includes(
        "Reminders is off on Studio Mac.",
      ),
    );
    const decline = async (
      id: RequestId,
      response:
        | { kind: "form"; answers: { decision: string[] } }
        | { kind: "external"; value: { decision: string } },
    ) =>
      testRpcData(
        host.origin,
        "commands.dispatch",
        {
          type: "request.respond",
          idempotencyKey: randomUUID(),
          requestId: id,
          expectedRevision: (await host.store.requests.revision(id))!,
          response,
        },
        { headers: host.ownerHeaders },
      );
    /** What a task waits for on a device, as `device-needs` Requests. */
    const deviceNeeds = async () =>
      (await host.store.requests.waitingOnUserPage({ userId: host.ownerId, limit: 10 })).requests
        .map(({ request }) => request)
        .filter(({ settlement }) => settlement?.subjectKind === "device-needs");
    const answers = async (through = gateway) => {
      const pending = pluginCall(through, queryMessages, {});
      const request = await pendingAccess(host);
      expect(request.command?.command).toMatchObject({
        type: "access.set",
        change: {
          kind: "plugin",
          pluginId: "apple-messages",
          source: { kind: "device" },
          rule: "allow",
        },
      });
      await decline(request.id, { kind: "form", answers: { decision: ["decline"] } });
      const messages = (await pending).raw.structuredContent;
      const listing = pluginCall(through, listReminders, {});
      await waitForCondition(async () => (await deviceNeeds()).length === 1);
      const [off] = await deviceNeeds();
      await decline(off!.id, { kind: "external", value: { decision: "declined" } });
      return { messages, off: off!, reminders: (await listing).raw.structuredContent };
    };
    const expectOwnReasons = (seen: Awaited<ReturnType<typeof answers>>) => {
      const text = JSON.stringify(seen);
      expect(text).not.toContain("This task runs read-only.");
      // Messages is on Ask first, so its read asks for access.
      expect(seen.messages).toMatchObject({ status: "declined", requestId: expect.any(String) });
      // Reminders is granted: what keeps its read is the Mac's missing permission.
      expect(seen.off).toMatchObject({
        presentation: { title: "Reminders is off on Studio Mac" },
        settlement: { needs: [{ kind: "os-permission", permission: "reminders" }] },
      });
      expect(seen.reminders).toMatchObject({ status: "declined", requestId: seen.off.id });
    };
    // At Full access, and the same for a Run of the task once it is supervised or accepts edits
    // automatically: a Run takes its task's mode when it starts, so each is a new Run of the task
    // made in that mode, with the task's grants.
    expectOwnReasons(await answers());
    let previous = run;
    for (const accessMode of ["approval-required", "auto-accept-edits"] as const) {
      await previous.complete();
      await host.store.updateThreadAccessMode({
        threadId: run.threadId,
        requestedBy: host.ownerId,
        accessMode,
      });
      const next = await dispatchCallerRun(host, caller, {
        key: `device-plugins-${accessMode}`,
        title: "Plan",
        threadId: run.threadId,
      });
      previous = next;
      closers.unshift(() => next.complete());
      expect(
        (
          await host.store.database
            .selectFrom("runs")
            .select("accessMode")
            .where("id", "=", next.runId as never)
            .executeTakeFirstOrThrow()
        ).accessMode,
      ).toBe(accessMode);
      const supervised = await integrationGateway(next.integrationTools);
      closers.unshift(() => supervised.close());
      expectOwnReasons(await answers(supervised));
    }
    expect(helper.invocations).toEqual([]);
  });

  it("finds, describes and calls device tools, mixes them with a cloud plugin, and refuses what approvals do not allow", async () => {
    const { host, helper, computer, gateway, calendar, reminders } = await start();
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
    const listEvents = await pluginPath(gateway, "list_events", "list_events");
    expect(listEvents).toBe(
      `tools[${JSON.stringify(localNamespace("calendar-studio-mac", `app_device_${calendar.connection.id}`))}].list_events`,
    );
    const described = await gateway.call("plugin_describe", { paths: [listEvents] });
    expect(JSON.stringify(described)).toContain("end: string");
    const page = { events: [], nextCursor: null };
    helper.answer = () => page;
    const listed = await pluginCall(gateway, listEvents, {
      end: "2026-10-07",
      start: "2026-10-01",
    });
    expect(listed.value).toEqual(page);
    expect(helper.invocations.at(-1)).toEqual({
      arguments: { end: "2026-10-07", start: "2026-10-01" },
      pluginId: "apple-calendar",
      tool: "list_events",
    });

    const batch = await gateway.call("plugin_call", {
      calls: [
        { path: listEvents, input: { start: "2026-10-01", end: "2026-10-02" } },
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

    // One program mixes the device tool with a cloud plugin's tool.
    const mixed = await gateway.call("plugin_execute", {
      code: `const events = await tools[${JSON.stringify(localNamespace("calendar-studio-mac", `app_device_${calendar.connection.id}`))}].list_events({ start: "2026-10-01", end: "2026-10-02" });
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
    expect(firstRule).toMatchObject({
      fromDevice: false,
      sources: [{ decision: "allow", own: "allow" }],
    });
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

    // The Mac approved Calendar for reading only: a change is refused before it reaches the Mac.
    const createEvent = await pluginPath(gateway, "create_event", "create_event");
    const discovery = await gateway.call("plugin_search", {
      namespace: localNamespace("calendar-studio-mac", `app_device_${calendar.connection.id}`),
    });
    expect(
      (discovery.items as { path: string; blocked?: unknown }[]).find(
        (item) => item.path === listEvents,
      ),
    ).not.toHaveProperty("blocked");
    expect(
      (discovery.items as { path: string; blocked?: unknown }[]).find(
        (item) => item.path === createEvent,
      ),
    ).toMatchObject({
      blocked: {
        code: "access_denied",
        message: expect.stringContaining("allows reading only"),
        next: expect.stringContaining("Use its read operations"),
      },
    });
    // The write it may not make is named without its input type or signature.
    expect(
      (discovery.items as { path: string }[]).find((item) => item.path === createEvent),
    ).not.toHaveProperty("input");
    const blockedDescription = await gateway.call("plugin_describe", { paths: [createEvent] });
    expect((blockedDescription.items as { blocked?: unknown }[])[0]).toMatchObject({
      blocked: { code: "access_denied", next: expect.stringContaining("Use its read operations") },
    });
    expect((blockedDescription.items as object[])[0]).not.toHaveProperty("signature");
    let sent = helper.invocations.length;
    const readOnly = await pluginCall(gateway, createEvent, {
      start: "2026-10-01T09:00",
      end: "2026-10-01T10:00",
      title: "Dentist",
    });
    expect(readOnly.raw).toMatchObject({
      isError: true,
      structuredContent: {
        error: {
          code: "access_denied",
          access: {
            target: {
              kind: "plugin",
              pluginId: "apple-calendar",
              source: { kind: "device", deviceId: computer.runnerId },
            },
            because: "tools",
            tool: "create_event",
          },
        },
      },
    });
    expect(helper.invocations).toHaveLength(sent);
    // A program finds the same marker in its own search and describe, and its refused call
    // fails with the Host's code.
    const calendarNamespace = localNamespace(
      "calendar-studio-mac",
      `app_device_${calendar.connection.id}`,
    );
    const inProgram = await gateway.call("plugin_execute", {
      code: `const found = await tools.search({ namespace: ${JSON.stringify(calendarNamespace)} });
const described = await tools.search.describe({ paths: [${JSON.stringify(createEvent)}] });
let refused = null;
try { await ${createEvent}({ start: "2026-10-01T09:00", end: "2026-10-01T10:00", title: "Dentist" }); }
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
    const blockedWrite = {
      code: "access_denied",
      message: "Calendar on Studio Mac allows reading only.",
    };
    expect(program.found.items.find(({ path }) => path === createEvent)).toMatchObject({
      blocked: blockedWrite,
    });
    expect(program.found.items.find(({ path }) => path === listEvents)).not.toHaveProperty(
      "blocked",
    );
    expect(program.described.items).toMatchObject([{ path: createEvent, blocked: blockedWrite }]);
    expect(program.refused).toMatchObject({
      code: "access_denied",
      message: "Calendar on Studio Mac allows reading only.",
      recovery: { instructions: expect.stringContaining("Use its read operations") },
    });
    expect(helper.invocations).toHaveLength(sent);

    // The person sees both apps in Plugins with what agents type, and turns Reminders Off
    // there: its calls are refused.
    const reminderPlugin = `app_device_${reminders.connection.id}`;
    const reminderNamespace = localNamespace("reminders-studio-mac", reminderPlugin);
    const owned = await testRpcData(
      host.origin,
      "plugins.installed.list",
      {},
      { headers: host.ownerHeaders },
    );
    expect(owned.local).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: `app_device_${calendar.connection.id}`,
          kind: "device-app",
          name: localNamespace("calendar-studio-mac", `app_device_${calendar.connection.id}`),
          computer: expect.objectContaining({ id: computer.runnerId }),
          unavailable: null,
          access: "all",
          toolCount: expect.any(Number),
        }),
        expect.objectContaining({ id: reminderPlugin, name: reminderNamespace }),
      ]),
    );
    // The list counts a local tool's tools; its own page reads them.
    const calendarTool = await testRpcData(
      host.origin,
      "devices.data-tools.get",
      { id: `app_device_${calendar.connection.id}` },
      { headers: host.ownerHeaders },
    );
    expect(calendarTool.tools).toEqual(
      expect.arrayContaining([
        { name: "list_events", readOnly: true },
        { name: "create_event", readOnly: false },
      ]),
    );
    expect(calendarTool.toolCount).toBe(calendarTool.tools.length);
    const setAccess = (access: "all" | "off") =>
      testRpcData(
        host.origin,
        "commands.dispatch",
        {
          type: "plugins.access.set",
          idempotencyKey: randomUUID(),
          pluginId: reminderPlugin,
          access,
        },
        { headers: host.ownerHeaders },
      );
    const create = `tools[${JSON.stringify(reminderNamespace)}].create_reminder`;
    await setAccess("off");
    const whileOff = await testRpcData(
      host.origin,
      "plugins.installed.list",
      {},
      { headers: host.ownerHeaders },
    );
    expect(whileOff.local.find(({ id }) => id === reminderPlugin)?.access).toBe("off");
    expect(
      await testRpcData(
        host.origin,
        "devices.data-tools.get",
        { id: reminderPlugin },
        { headers: host.ownerHeaders },
      ),
    ).toMatchObject({ access: "off" });
    await expectPluginSettingRefusal(
      gateway,
      reminderNamespace,
      create,
      { title: "Renew passport" },
      "Off",
    );
    expect(helper.invocations).toHaveLength(sent);
    await setAccess("all");
    expect(
      await testRpcData(
        host.origin,
        "devices.data-tools.get",
        { id: reminderPlugin },
        { headers: host.ownerHeaders },
      ),
    ).toMatchObject({ access: "all" });

    // A change whose answer is lost is an unknown outcome, sent once and never again.
    helper.answer = () => {
      throw new ComputerUseBridgeError(
        "outcome-unknown",
        "The Opensteer desktop app stopped answering; the change may already have been made.",
      );
    };
    sent = helper.invocations.length;
    const lost = await pluginCall(
      gateway,
      `tools[${JSON.stringify(reminderNamespace)}].update_reminder`,
      {
        completed: true,
        id: "R1",
      },
    );
    expect(lost.raw).toMatchObject({
      isError: true,
      structuredContent: {
        error: {
          code: "outcome_unknown",
          message:
            "Studio Mac did not confirm this. Check whether it happened before trying again.",
          next: "Check current state before repeating the write.",
        },
      },
    });
    expect(helper.invocations).toHaveLength(sent + 1);
    // The call itself is never recorded as completed, and keeps no result.
    expect(
      await host.store.database
        .selectFrom("pluginExecutions")
        .select(["state", "result"])
        .orderBy("createdAt", "desc")
        .limit(1)
        .execute(),
    ).toEqual([{ state: "interrupted", result: null }]);

    // Offline: the task's listing says what the call says, in the task's own words, once on the
    // app; the call says it is offline and nothing is rerouted.
    await computer.close();
    // The person's Plugins screen says it is offline.
    await waitForCondition(async () => {
      const owned = await testRpcData(
        host.origin,
        "plugins.installed.list",
        {},
        { headers: host.ownerHeaders },
      );
      return JSON.stringify(owned.local).includes("Studio Mac is offline");
    }, 30_000);
    sent = helper.invocations.length;
    const offline = await pluginCall(gateway, listEvents, {
      end: "2026-10-07",
      start: "2026-10-01",
    });
    const offlineError = {
      code: "computer_offline",
      message: "Device is offline. Do not request access.",
      next: `computerId=${computer.runnerId}, access=apple-calendar. Continue without it and tell the person what the message says.`,
    };
    expect(offline.raw, JSON.stringify(offline.raw)).toMatchObject({
      isError: true,
      structuredContent: { error: offlineError },
    });
    const offlineSearch = await gateway.call("plugin_search", {
      namespace: localNamespace("calendar-studio-mac", `app_device_${calendar.connection.id}`),
    });
    expect(offlineSearch).toMatchObject({
      items: expect.arrayContaining([expect.objectContaining({ path: listEvents })]),
      namespaces: [expect.objectContaining({ blocked: offlineError })],
    });
    // Said once, on the app: its tools carry no marker of their own.
    expect(
      (offlineSearch.items as { path: string; blocked?: unknown }[]).filter(
        ({ blocked }) => blocked !== undefined,
      ),
    ).toEqual([]);
    expect(helper.invocations).toHaveLength(sent);
  }, 240_000);

  it("serves a Trigger program's device call with the Trigger's own authority", async () => {
    const {
      host,
      helper,
      caller: hosting,
      gateway,
      run,
      calendar,
      computer,
    } = await start({ messages: true });
    await pluginPath(gateway, "list_events", "list_events");
    const page = { events: [{ id: "E1" }], nextCursor: null };
    helper.answer = () => page;
    const { caller, mcp } = await triggerCaller(host, hosting, run.threadId);
    const result = await host.runtime.pluginTools!.handlers().plugin_execute!({
      caller,
      operationKey: "trigger-device-call",
      input: {
        code: `return await tools[${JSON.stringify(localNamespace("calendar-studio-mac", `app_device_${calendar.connection.id}`))}].list_events({ start: "2026-10-01", end: "2026-10-02" });`,
      },
    });
    expect(result).toMatchObject({
      status: "completed",
      result: { execution: { ok: true, value: page } },
    });
    expect(helper.invocations.at(-1)).toMatchObject({ tool: "list_events" });

    const devices = host.runtime.devices;
    const handlers = new DeviceToolHandlers({
      devices,
      access: new AccessAsk(
        host.store.database,
        () =>
          new CommandRequestService({
            database: host.store.database,
            requests: host.store.requests,
            store: new CommandRequestStore(host.store.database, host.store.requests),
          }),
      ),
    });
    // The person's own server on the hosting computer: a plugin this Trigger may ask to change.
    const pluginId = await seedServerPlugin(host.store.database, {
      ownerId: host.ownerId,
      runnerId: computer.runnerId,
      name: "policy-fixture",
      threadId: run.threadId,
      descriptor: {
        kind: "launch",
        launch: {
          type: "stdio",
          command: "node",
          args: ["fixture-server.js"],
          env: {},
          cwd: "/tmp",
        },
      },
    });
    const ask = {
      kind: "data-app",
      dataApp: "messages",
      computerId: DeviceIdSchema.parse(computer.runnerId),
      access: "read",
    } as const;
    const call = {
      caller,
      operationKey: "trigger-calendar-access",
      input: { ask, reason: "Use this tool on the morning schedule" },
    } as const;
    const asked = await handlers.requestAppAccess(call, ask);
    expect(asked).toMatchObject({
      kind: "person.question",
      status: "pending",
      replayed: false,
      next: expect.stringContaining("The person was asked"),
    });
    expect(await handlers.requestAppAccess(call, ask)).toMatchObject({
      requestId: asked.requestId,
      replayed: true,
      status: "pending",
    });

    helper.grants.contacts = "granted";
    helper.grants["full-disk-access"] = "granted";
    helper.grants.automation = "granted";
    const messagesPath = await pluginPath(gateway, "query_messages", "query_messages");
    const before = helper.invocations.length;
    const query = () =>
      host.runtime.pluginTools!.handlers().plugin_call!({
        caller,
        operationKey: "trigger-messages",
        input: { calls: { path: messagesPath, input: { sql: "SELECT 1" } } },
      });
    const implicit = await query();
    expect(implicit).toMatchObject({
      status: "pending",
      requestId: asked.requestId,
      replayed: true,
    });
    expect(helper.invocations).toHaveLength(before);

    const database = host.store.database;
    await testRpcData(
      host.origin,
      "commands.dispatch",
      {
        type: "plugins.access.set",
        idempotencyKey: randomUUID(),
        pluginId,
        access: "off",
      },
      { headers: host.ownerHeaders },
    );
    const triggerGateway = await integrationGateway(mcp);
    closers.unshift(() => triggerGateway.close());
    const command = {
      command: { type: "plugins.access.set", pluginId, access: "all" },
      reason: "Use this tool on the morning schedule",
    };
    const proposal = await triggerGateway.call("opensteer_command", command);
    expect(proposal).toMatchObject({
      status: "pending",
      requestId: expect.any(String),
      next: expect.stringContaining("The person decides in Opensteer"),
    });
    expect(await triggerGateway.call("opensteer_command", command)).toMatchObject({
      requestId: proposal.requestId,
      status: "pending",
    });
    for (const requestId of [asked.requestId!, RequestIdSchema.parse(proposal.requestId)]) {
      expect(
        await database
          .selectFrom("requests")
          .select(["originatingOccurrenceId", "originatingRunId", "mode"])
          .where("id", "=", requestId)
          .executeTakeFirstOrThrow(),
      ).toEqual({
        originatingOccurrenceId: caller.program.occurrenceId,
        originatingRunId: null,
        mode: "durable",
      });
      expect(
        await database
          .selectFrom("requestContinuations")
          .select("status")
          .where("requestId", "=", requestId)
          .executeTakeFirst(),
      ).toBeUndefined();
    }
    const requestId = asked.requestId!;
    await testRpcData(
      host.origin,
      "commands.dispatch",
      {
        type: "request.command.approve",
        requestId,
        idempotencyKey: randomUUID(),
        expectedRevision: (await host.store.requests.revision(requestId))!,
      },
      { headers: host.ownerHeaders },
    );
    expect((await host.store.requests.get(requestId))?.status).toBe("fulfilled");
    const rows = { columns: ["guid"], rows: [["chat-1"]], truncated: false };
    helper.answer = () => rows;
    expect(helper.invocations).toHaveLength(before);
    const resumed = await query();
    expect(resumed, JSON.stringify(resumed)).toMatchObject({
      status: "completed",
      result: { execution: { value: { ok: true, value: rows } } },
    });
    expect(helper.invocations.slice(before)).toMatchObject([{ tool: "query_messages" }]);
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
