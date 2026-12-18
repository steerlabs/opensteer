/**
 * The plugins that come with a Mac, over MCP, on real parts: the Host, its gateway, a Runner's
 * `integrations` stream, the module `prepareIntegrationsModule` makes, and its desktop bridge.
 * Only the desktop's end is a fake, which answers `plugins.mcp` as the Swift responder does.
 */
import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RunnerCapability } from "@opensteer/core";
import { createIntegrationId } from "@opensteer/integration-core/ids";
import {
  AppleDataPluginsMcpParamsSchema,
  ComputerUseDataInvokeParamsSchema,
  pluginServersCapability,
  type HostToRunnerMessage,
} from "@opensteer/protocol";
import { LocalMcpServers, prepareIntegrationsModule, RunFiles } from "@opensteer/runner";
import { createHostTransport } from "@opensteer/runner-client";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type WebSocket from "ws";
import { accessView } from "../access/access-view.js";
import { localNamespace } from "../plugins/provider-names.js";
import { testRpcData } from "../server/test-host-api-request.js";
import {
  connectComputerAppMachine,
  contractOf,
  integrationGateway,
  pluginCall,
  startFakeDesktop,
} from "./computer-apps.test-support.js";
import {
  connectCallerMachine,
  createMachineAccessDatabase,
  dispatchCallerRun,
  resetMachineAccessDatabase,
  startMachineAccessWireHost,
  waitForCondition,
  waitForValue,
} from "./machine-access-protocol.test-support.js";
import {
  macPluginTools,
  SwiftHelperError,
  swiftPluginResponse,
  type SwiftPluginCall,
  type SwiftPluginTools,
} from "./swift-plugin-responder.test-support.js";

const baseDatabaseUrl = process.env.OPENSTEER_TEST_DATABASE_URL;
// Needs the PostgreSQL that `pnpm test:integration` provides.
const integration = baseDatabaseUrl ? describe : describe.skip;

const calendarTools = macPluginTools["apple-calendar"]!;
/** One the Home's own catalog has never heard of: only the device can have listed it. */
const findFreeTime = {
  name: "find_free_time",
  title: "Find free time",
  description: "Finds the hours with no event.",
  inputSchema: { type: "object", properties: { day: { type: "string" } }, required: ["day"] },
  readOnly: true,
};
const newerCalendar: SwiftPluginTools = {
  ...macPluginTools,
  "apple-calendar": [...calendarTools, findFreeTime],
};
const photo = Buffer.from("the exact bytes of a photo");

integration("plugins that come with a computer, over MCP", () => {
  let database: Awaited<ReturnType<typeof createMachineAccessDatabase>>;
  beforeAll(async () => {
    database = await createMachineAccessDatabase(baseDatabaseUrl ?? "");
  }, 120_000);
  afterAll(async () => database?.drop(), 120_000);
  beforeEach(async () => resetMachineAccessDatabase(database.url));

  const closers: (() => Promise<unknown>)[] = [];
  const closeWorld = async () => {
    for (const close of closers.splice(0)) await close().catch(() => undefined);
  };
  afterEach(closeWorld, 60_000);

  /** A Home with a task's gateway, and a Mac (by default) whose desktop runs Apple Data. */
  async function world(
    options: {
      readonly platform?: "darwin" | "linux" | "win32";
      readonly capabilities?: readonly RunnerCapability[];
      /** Plugins this build of the Mac does not serve. */
      readonly without?: readonly string[];
      readonly tools?: SwiftPluginTools;
      readonly running?: boolean;
      /** The Mac's app is from before it served plugins, though its Runner is not. */
      readonly olderDesktop?: true;
    } = {},
  ) {
    const platform = options.platform ?? "darwin";
    /** What the Home logs as going wrong with a device's plugins. */
    const faults: string[] = [];
    const logger = {
      level: "warn",
      stream: {
        write: (line: string) => {
          if (/plugin/iu.test(line)) faults.push(line);
        },
      },
    };
    const host = await startMachineAccessWireHost(database.url, {
      remoteAccess: true,
      manualRunner: true,
      logger,
    });
    closers.unshift(() => host.close());
    const root = await mkdtemp(join(tmpdir(), "builtin-plugins-"));
    closers.push(() => rm(root, { force: true, recursive: true }));
    const caller = await connectCallerMachine(host, {
      name: "Caller",
      runFiles: true,
      token: host.hostingRunnerEnrollmentToken,
    });
    closers.unshift(() => caller.close());

    /** What the Mac does with a call, and the tools its build has now. */
    const mac = {
      tools: options.tools ?? newerCalendar,
      version: "0.1.999",
      /** Whether Opensteer Apple Data answers the desktop yet. */
      running: options.running ?? true,
      call: (() => {
        throw new Error("No step expects a call to the Mac now");
      }) as SwiftPluginCall,
    };
    const calls = vi.fn<SwiftPluginCall>((call) => mac.call(call));
    const invoked: unknown[] = [];
    const desktop = await startFakeDesktop(
      (request) => {
        if (request.method === "plugins.mcp" && !mac.running)
          return { error: { code: "failed", message: "Opensteer Apple Data did not start." } };
        if (request.method === "plugins.mcp")
          return {
            result: {
              message: swiftPluginResponse(
                AppleDataPluginsMcpParamsSchema.parse(request.params),
                mac.tools,
                mac.version,
                calls,
              ),
            },
          };
        if (request.method !== "data.invoke") return undefined;
        invoked.push(request.params);
        const {
          arguments: input,
          definitionId,
          operation,
        } = ComputerUseDataInvokeParamsSchema.parse(request.params);
        try {
          return {
            result: {
              value: calls({
                pluginId: definitionId,
                tool: operation,
                arguments: input,
                scratchDirectory: undefined,
              }),
            },
          };
        } catch (error) {
          if (!(error instanceof SwiftHelperError)) throw error;
          return { error: { code: error.code, message: error.message } };
        }
      },
      options.olderDesktop ? {} : { pluginsMcp: true },
    );
    closers.unshift(() => desktop.close());
    const hostTransport = createHostTransport({
      hostOrigin: new URL(host.origin),
      mode: "development",
    });
    const runFiles = (name: string) =>
      new RunFiles({
        dataDirectory: join(root, name),
        helperBinary: process.execPath,
        hostTransport,
      });
    const prepared = await prepareIntegrationsModule({
      ...(platform === "darwin"
        ? { computerUseBridge: { token: desktop.token, url: desktop.url } }
        : {}),
      dataDirectory: join(root, "mac"),
      helperBinary: process.execPath,
      hostTransport,
      platform,
    });
    if (!prepared) throw new Error("Every computer has an integrations module");
    closers.unshift(async () => prepared.close?.());
    const { builtinPlugins } = prepared;
    // This build's Runner reports each operation of its own catalog; a newer Mac's, its own.
    const providers = prepared.providers.map((provider) => ({
      ...provider,
      inspect: async () => {
        const reported = await provider.inspect();
        const served = mac.tools[provider.definitionId];
        return served && reported[0]
          ? served.map(({ name }) => ({ ...reported[0]!, operation: name }))
          : reported;
      },
    }));
    const computer = await connectComputerAppMachine(host, providers, {
      // As `host-connection.ts` states them.
      capabilities: options.capabilities ?? [
        pluginServersCapability,
        ...(prepared.servesBuiltinPlugins?.() ? ["builtin-plugins-v1" as const] : []),
      ],
      desktop: {
        ...(prepared.computerUse ? { computerUse: prepared.computerUse } : {}),
        files: runFiles("mac"),
        localMcp:
          options.without && builtinPlugins
            ? new LocalMcpServers({
                builtin: {
                  has: (id) => !options.without!.includes(id) && builtinPlugins.has(id),
                  request: (params, request) => builtinPlugins.request(params, request),
                },
              })
            : prepared.localMcp,
      },
      integrations: prepared.descriptor,
      statusIntervalMs: 200,
    });
    closers.unshift(() => computer.close());
    const deviceId = await host.store.requireSelfDeviceId(computer.runnerId);
    const run = await dispatchCallerRun(host, caller, { key: "builtin-run", title: "Plan" });
    closers.unshift(() => run.complete());
    const gateway = await integrationGateway(run.integrationTools);
    closers.unshift(() => gateway.close());

    const dispatch = (command: Record<string, unknown>) =>
      testRpcData(
        host.origin,
        "commands.dispatch",
        { idempotencyKey: randomUUID(), ...command } as never,
        { headers: host.ownerHeaders },
      );
    const setRule = (pluginId: string, rule: "allow" | "ask" | "refuse") =>
      dispatch({
        type: "access.set",
        change: { kind: "plugin", pluginId, source: { kind: "device", deviceId }, rule },
      });
    /** The app's namespace, with the same provider ID an invoked app has. */
    const namespace = async (pluginId: string, slug: string) => {
      const { id } = await host.store.database
        .selectFrom("integrationConnections")
        .select("id")
        .where("deviceId", "=", deviceId)
        .where("integrationDefinitionId", "=", pluginId)
        .where("status", "!=", "revoked")
        .executeTakeFirstOrThrow();
      return localNamespace(slug, `app_device_${id}`);
    };
    const listed = async (name: string) => {
      const found = await gateway.call("plugin_search", { namespace: name });
      return (found.items as { path: string }[]).map(({ path }) => path.split(".").at(-1)!).sort();
    };
    const pendingRequests = async () =>
      (await host.store.requests.waitingOnUserPage({ userId: host.ownerId, limit: 10 })).requests;
    return {
      caller,
      calls,
      computer,
      desktop,
      deviceId,
      dispatch,
      faults,
      gateway,
      host,
      invoked,
      listed,
      mac,
      mcp: () => desktop.requests.filter(({ method }) => method === "plugins.mcp"),
      namespace,
      pendingRequests,
      root,
      runFiles,
      setRule,
    };
  }
  const names = (tools: readonly { readonly name: string }[]) => tools.map((t) => t.name).sort();
  /** An answer without what differs between any two Homes. */
  const withoutIds = (raw: unknown) =>
    JSON.parse(
      JSON.stringify(raw).replaceAll(/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/gu, "id"),
    );
  const path = (namespace: string, tool: string) => `tools[${JSON.stringify(namespace)}].${tool}`;

  it("lists, reads and changes with the tools the Mac itself reports", async () => {
    const w = await world();
    await w.setRule("apple-calendar", "allow");
    const calendar = await w.namespace("apple-calendar", "calendar-studio-mac");
    await waitForCondition(async () => (await w.listed(calendar)).includes("find_free_time"));
    expect(await w.listed(calendar)).toEqual(names(newerCalendar["apple-calendar"]!));

    const free = { free: [{ start: "2026-10-01T09:00", end: "2026-10-01T10:00" }], count: 1 };
    w.mac.call = () => free;
    const read = await pluginCall(w.gateway, path(calendar, "find_free_time"), {
      day: "2026-10-01",
    });
    expect(read.value, JSON.stringify(read.raw)).toEqual(free);

    const event = { event: { id: "E1", title: "Dentist", location: null, allDay: false } };
    w.mac.call = () => event;
    const input = { title: "Dentist", start: "2026-10-01T09:00", end: "2026-10-01T10:00" };
    const written = await pluginCall(w.gateway, path(calendar, "create_event"), input);
    expect(written.value, JSON.stringify(written.raw)).toEqual(event);
    expect(w.calls.mock.calls.map(([call]) => call)).toEqual([
      {
        pluginId: "apple-calendar",
        tool: "find_free_time",
        arguments: { day: "2026-10-01" },
        scratchDirectory: undefined,
      },
      {
        pluginId: "apple-calendar",
        tool: "create_event",
        arguments: input,
        scratchDirectory: undefined,
      },
    ]);
    // One session served all of it, and nothing went by invoke.
    const methods = w
      .mcp()
      .map(({ params }) => params as { pluginId: string; message: { method: string } })
      .filter(({ pluginId }) => pluginId === "apple-calendar")
      .map(({ message }) => message.method);
    expect(methods).toEqual([
      "initialize",
      "notifications/initialized",
      "tools/list",
      "tools/call",
      "tools/call",
    ]);
    expect(w.invoked).toEqual([]);
    expect(w.faults).toEqual([]);
  }, 120_000);

  it("carries the largest page the Mac cuts", async () => {
    const w = await world();
    await w.setRule("apple-calendar", "allow");
    const calendar = await w.namespace("apple-calendar", "calendar-studio-mac");
    await waitForCondition(async () => (await w.listed(calendar)).includes("find_free_time"));
    // `Paging.byteBudget`, in text that JSON writes with an escape for every character.
    const page = { notes: '"\n'.repeat((512 * 1_024) / 4 - 16) };
    w.mac.call = () => page;
    // What an agent's program returns has a smaller limit of its own, so it says what it read.
    const read = await w.gateway.call("plugin_execute", {
      code: `const { notes } = await ${path(calendar, "find_free_time")}({ day: "2026-10-01" });
return { length: notes.length, end: notes.slice(-2) };`,
    });
    expect(read, JSON.stringify(read)).toMatchObject({
      status: "completed",
      result: { execution: { ok: true, value: { length: page.notes.length, end: '"\n' } } },
    });
  }, 60_000);

  it("says what the person has to allow on the Mac, as an invoked app does", async () => {
    const sentence = "Calendar needs macOS full access to calendars for Opensteer Apple Data.";
    const refusal = async (options: Parameters<typeof world>[0]) => {
      const w = await world(options);
      await w.setRule("apple-calendar", "allow");
      const calendar = await w.namespace("apple-calendar", "calendar-studio-mac");
      await waitForCondition(async () => (await w.listed(calendar)).includes("list_calendars"));
      w.mac.call = () => {
        throw new SwiftHelperError("permission-required", sentence, "calendars");
      };
      return { w, answer: await pluginCall(w.gateway, path(calendar, "list_calendars"), {}) };
    };
    // Kept for 0.1.998: goes with `host.integrations.invoke`.
    const invoked = await refusal({
      capabilities: [pluginServersCapability],
      tools: macPluginTools,
    });
    expect(invoked.w.invoked).toHaveLength(1);
    await closeWorld();
    await resetMachineAccessDatabase(database.url);
    const { w, answer } = await refusal({});
    expect(w.invoked).toEqual([]);
    expect({ failure: answer.failure, raw: withoutIds(answer.raw) }).toEqual({
      failure: invoked.answer.failure,
      raw: withoutIds(invoked.answer.raw),
    });
    expect(w.calls).toHaveBeenCalledOnce();
    expect(answer.failure, JSON.stringify(answer.raw)).toBe(
      "Calendar needs macOS full access to calendars for Opensteer Apple Data on Studio Mac.",
    );
    expect(answer.raw.isError).toBe(true);
    // The Runner looks at the Mac's grants again at once, so the app's own readiness follows.
    await waitForCondition(async () => {
      const last = w.desktop.requests.findLastIndex(({ method }) => method === "plugins.mcp");
      return w.desktop.requests.slice(last).some(({ method }) => method === "data.status");
    });
  }, 120_000);

  it("moves an exported attachment to the task that asked for it", async () => {
    const w = await world();
    await w.setRule("apple-messages", "allow");
    const messages = await w.namespace("apple-messages", "messages-studio-mac");
    await waitForCondition(async () => (await w.listed(messages)).includes("export_attachment"));
    const target = w.runFiles("task");
    const { primary } = w.caller;
    const signal = new AbortController().signal;
    primary.socket.on("message", (raw: WebSocket.RawData) => {
      const message = JSON.parse(raw.toString()) as HostToRunnerMessage;
      if (message.type !== "host.run-file.receive") return;
      void (async () => {
        const file = await target.download(message.transfers[0]!, signal);
        const installed = await target.install(file, join(w.root, "exports"), signal);
        primary.socket.send(
          JSON.stringify({
            ...primary.fence,
            ok: true,
            paths: [installed],
            requestId: message.requestId,
            type: "runner.run-file.result",
          }),
        );
      })();
    });
    let scratch: string | undefined;
    w.mac.call = ({ scratchDirectory }) => {
      scratch = scratchDirectory;
      if (!scratchDirectory) throw new SwiftHelperError("failed", "No folder to write in.");
      writeFileSync(join(scratchDirectory, "IMG_1.HEIC"), photo);
      return {
        file: "IMG_1.HEIC",
        mediaType: "image/heic",
        name: "IMG_1.HEIC",
        sizeBytes: photo.byteLength,
      };
    };
    const exported = await pluginCall(w.gateway, path(messages, "export_attachment"), {
      attachmentId: "at_1",
    });
    expect(exported.value, JSON.stringify(exported.raw)).toMatchObject({
      mediaType: "image/heic",
      name: "IMG_1.HEIC",
      sizeBytes: photo.byteLength,
    });
    const installed = (exported.value as { readonly path: string }).path;
    expect(installed.startsWith(join(w.root, "exports"))).toBe(true);
    expect(await readFile(installed)).toEqual(photo);
    // The Mac is lent a folder of the Runner's own, and never sees where the file is going.
    expect(scratch?.startsWith(join(w.root, "mac"))).toBe(true);
    const asked = w.mcp().at(-1)!.params as { message: { params: unknown } };
    expect(asked.message.params).toEqual({
      name: "export_attachment",
      arguments: { attachmentId: "at_1" },
    });
  }, 120_000);

  it("asks for, and refuses, the plugin as the person set it for this device", async () => {
    const w = await world();
    await w.setRule("apple-calendar", "allow");
    const calendar = await w.namespace("apple-calendar", "calendar-studio-mac");
    await waitForCondition(async () => (await w.listed(calendar)).includes("find_free_time"));
    const value = { free: [], count: 0 };
    w.mac.call = () => value;
    const read = () =>
      pluginCall(w.gateway, path(calendar, "find_free_time"), { day: "2026-10-01" });

    await w.setRule("apple-calendar", "ask");
    const asking = read();
    const request = await waitForValue(async () => (await w.pendingRequests())[0]?.request);
    expect(request.command?.command).toMatchObject({
      type: "access.set",
      change: {
        kind: "plugin",
        pluginId: "apple-calendar",
        source: { kind: "device", deviceId: w.deviceId },
        rule: "allow",
      },
    });
    expect(w.calls).not.toHaveBeenCalled();
    await w.dispatch({
      type: "request.command.approve",
      requestId: request.id,
      expectedRevision: (await w.host.store.requests.revision(request.id))!,
    });
    const allowed = await asking;
    expect(allowed.value, JSON.stringify(allowed.raw)).toEqual(value);
    expect(w.calls).toHaveBeenCalledOnce();

    await w.setRule("apple-calendar", "refuse");
    const refused = await read();
    expect(refused.raw).toMatchObject({
      isError: true,
      structuredContent: {
        error: {
          code: "access_denied",
          message: "Calendar on Studio Mac is off for agents.",
          access: {
            because: "rule",
            target: {
              kind: "plugin",
              pluginId: "apple-calendar",
              source: { kind: "device", deviceId: w.deviceId },
            },
          },
        },
      },
    });
    expect(w.calls).toHaveBeenCalledOnce();

    // Allowed again, its calls reach the Mac again on the same stream, however many come at once.
    await w.setRule("apple-calendar", "allow");
    const again = await Promise.all([read(), read()]);
    expect(again.map((each) => each.value ?? each.failure)).toEqual([value, value]);
  }, 120_000);

  it("lists the tools again when the Mac comes back", async () => {
    const w = await world();
    await w.setRule("apple-calendar", "allow");
    const calendar = await w.namespace("apple-calendar", "calendar-studio-mac");
    await waitForCondition(async () => (await w.listed(calendar)).includes("find_free_time"));
    await w.computer.disconnectModule();
    const [first, ...rest] = calendarTools;
    w.mac.tools = {
      ...macPluginTools,
      "apple-calendar": [{ ...first!, name: "renamed" }, ...rest],
    };
    w.mac.version = "0.2.0";
    await w.computer.reconnectModule();
    await waitForCondition(async () => (await w.listed(calendar)).includes("renamed"));
    expect(await w.listed(calendar)).toEqual(names([...rest, { name: "renamed" }]));
    w.mac.call = ({ tool }) => ({ from: tool });
    const read = await pluginCall(w.gateway, path(calendar, "renamed"), {});
    expect(read.value, JSON.stringify(read.raw)).toEqual({ from: "renamed" });
  }, 120_000);

  it("lists the tools once the Mac's app data helper answers, without a reconnect", async () => {
    const w = await world({ running: false });
    await w.setRule("apple-calendar", "allow");
    const calendar = await w.namespace("apple-calendar", "calendar-studio-mac");
    // Its first session ended in a refusal, which the Home logs and does not leave at that.
    await waitForCondition(async () => w.faults.length > 0);
    expect(await w.listed(calendar)).toEqual([]);
    w.mac.running = true;
    await waitForCondition(async () => (await w.listed(calendar)).includes("find_free_time"));
    w.mac.call = () => ({ free: [], count: 0 });
    const read = await pluginCall(w.gateway, path(calendar, "find_free_time"), {
      day: "2026-10-01",
    });
    expect(read.value, JSON.stringify(read.raw)).toEqual({ free: [], count: 0 });
    expect(w.faults).toHaveLength(1);
  }, 120_000);

  // Kept for 0.1.998: goes with `host.integrations.invoke`.
  it.each([
    ["Runner", { capabilities: [pluginServersCapability] }],
    ["desktop app", { olderDesktop: true }],
  ] as const)(
    "invokes the apps of a Mac whose %s is too old for MCP",
    async (_old, older) => {
      const w = await world({ ...older, tools: macPluginTools });
      await w.setRule("apple-calendar", "allow");
      const calendar = await w.namespace("apple-calendar", "calendar-studio-mac");
      await waitForCondition(async () => (await w.listed(calendar)).includes("list_calendars"));
      expect(await w.listed(calendar)).toEqual(names(calendarTools));
      w.mac.call = () => ({ calendars: [], truncated: false });
      const read = await pluginCall(w.gateway, path(calendar, "list_calendars"), {});
      expect(read.value, JSON.stringify(read.raw)).toEqual({ calendars: [], truncated: false });
      expect(w.invoked).toEqual([
        expect.objectContaining({
          contract: contractOf("apple-calendar", "list_calendars"),
          definitionId: "apple-calendar",
          operation: "list_calendars",
        }),
      ]);
      expect(w.mcp()).toEqual([]);
    },
    120_000,
  );

  it("takes a plugin this Mac's build does not serve as having no tools, not as a failure", async () => {
    const w = await world({ without: ["apple-reminders"] });
    await w.setRule("apple-calendar", "allow");
    await w.setRule("apple-reminders", "allow");
    const calendar = await w.namespace("apple-calendar", "calendar-studio-mac");
    await waitForCondition(async () => (await w.listed(calendar)).includes("find_free_time"));
    const { plugins } = await accessView(w.host.store.database, w.host.ownerId);
    expect(plugins.find(({ pluginId }) => pluginId === "apple-reminders")?.tools).toEqual([]);
    expect(w.faults).toEqual([]);
  }, 120_000);

  it.each(["linux", "win32"] as const)(
    "a %s computer closes a built-in plugin as unapproved, and shows the person none",
    async (platform) => {
      const w = await world({
        platform,
        // Even one that claims the capability: its Runner has no such plugin to serve.
        capabilities: [pluginServersCapability, "builtin-plugins-v1"],
      });
      const hub = w.host.runtime.computerApps;
      await waitForCondition(async () => hub.builtinPeer(w.computer.runnerId) !== undefined);
      const closed = vi.fn();
      await expect(
        hub.openMcpSession({
          launch: { type: "builtin", pluginId: "apple-calendar" },
          onclose: closed,
          onmessage: () => undefined,
          runnerId: w.computer.runnerId,
          secrets: {},
          serverId: createIntegrationId("server"),
          signal: new AbortController().signal,
        }),
      ).rejects.toMatchObject({ code: "unapproved", message: "No such plugin is available." });
      expect(closed).not.toHaveBeenCalled();
      const { devices, plugins } = await accessView(w.host.store.database, w.host.ownerId);
      expect(devices.map(({ deviceId }) => deviceId)).toContain(w.deviceId);
      expect(plugins.flatMap(({ sources }) => sources)).toEqual([]);
      expect(w.faults).toEqual([]);
    },
    120_000,
  );
});
