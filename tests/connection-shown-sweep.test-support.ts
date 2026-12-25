import { randomUUID } from "node:crypto";

import { pluginFixtureFiles, pluginFixtureRegistry } from "../scripts/plugin-engine/fixture.js";
import { stateAreas } from "../packages/agent-tools/src/tools/index.js";
import type { AgentGrant } from "../packages/core/src/index.js";
import type { LocalMcpTool } from "../packages/integration-core/src/index.js";
import { localNamespace } from "../apps/host/src/plugins/provider-names.js";
import { connectAgent } from "../apps/host/src/runtime/connected-agent.test-support.js";
import { chooseAccess, macAppTarget } from "../apps/host/src/mcp/device-things.test-support.js";
import { connectPluginMac } from "../apps/host/src/runtime/plugin-mac.test-support.js";

import {
  connectCallerMachine,
  startMachineAccessWireHost,
} from "../apps/host/src/runtime/machine-access-protocol.test-support.js";

export type Agent = Awaited<ReturnType<typeof connectAgent>>;
/** A value standing in for an id that each grant names differently: resolved per grant. */
export type Named = "calendar" | "device" | "app" | "namespace";
export type Value = string | { readonly named: Named; readonly form?: (value: string) => string };
export type Args = Record<string, unknown>;

export const notesBundle = "com.apple.notes";
export const calendarTools = ["list_calendars", "list_events", "create_event"] as const;
export const dentist = { title: "Dentist", start: "2026-10-01T09:00", end: "2026-10-01T10:00" };
export const day = { start: "2026-11-26", end: "2026-11-27" };
export const inputOf = (tool: string) =>
  tool === "create_event" ? dentist : tool === "list_events" ? day : {};

/** A discover id for a Mac app, as discover makes it. */
export const appId = (deviceId: string, bundleId: string) =>
  `app:${Buffer.from(JSON.stringify([deviceId, bundleId])).toString("base64url")}`;
/** The engine's namespace for a Calendar plugin on its first Mac. */
export const namespaceOf = (pluginId: string) =>
  localNamespace("calendar", `app_server_${pluginId}`);
/** A tool's path in each form the engine takes: dot, bracket, and with its name escaped. */
export const pathForms = (namespace: string, tool: string) => [
  `tools[${JSON.stringify(namespace)}].${tool}`,
  `tools[${JSON.stringify(namespace)}][${JSON.stringify(tool)}]`,
  `tools[${JSON.stringify(namespace)}].${tool.replaceAll("_", "%5F")}`,
];

/** Fields that carry no id: the sweep never puts one there. */
export const notAnId = new Set([
  "code",
  "reason",
  "operationKey",
  "message",
  "title",
  "detail",
  "query",
  "cursor",
  "readOnly",
  "delivery",
  "freshContext",
  "mode",
  "timeoutMs",
  "waitMs",
  "onPending",
  "occurrenceLimit",
  "systemRole",
  "action",
  "resource",
  "view",
  "limit",
  "runLimit",
  "maxCharsPerItem",
  "textOffset",
  "questions",
  "calls",
  "command",
  "area",
]);

/**
 * Every tool a connection can be listed, with the calls the sweep makes of it besides one with
 * each id the fixtures know in each of its id fields. A tool a connection is listed that is not
 * here fails the sweep: it must say what it shows before it ships.
 */
export const sweep: Record<string, (ids: readonly Value[]) => Args[]> = {
  // A valid question asks the person; its plain and id-carrying calls are swept.
  ask_person: () => [{}],
  discover: (ids) => [
    {},
    { query: "Calendar" },
    { query: "Notes" },
    { query: "Studio Mac" },
    ...ids.map((id) => ({ id })),
  ],
  opensteer_commands: () => [{}, { family: "devices" }, { family: "apps" }, { type: "x" }],
  opensteer_command: () => [{}, { command: { type: "x" } }],
  opensteer_state: () => stateAreas.map((area) => ({ area })),
  opensteer_request_read: () => [{ waitMs: 0 }],
  show_to_person: (ids) => [{}, ...ids.map((tabId) => ({ target: { tabId } }))],
  opensteer_plugin_catalog: () => [
    {},
    { search: "Calendar" },
    { search: "Notes" },
    { search: "fixture" },
  ],
  plugin_resources: (ids) =>
    ["schedules", "workflows", "webhooks"].flatMap((resource) =>
      ids.map((pluginId) => ({ pluginId, resource })),
    ),
  browser_connect: () => [{}],
  browser_use: () => [{ code: "return 1" }],
  // A valid ask opens a Request: the plain and id-carrying calls are swept.
  saved_login_request: () => [{}],
  card_request: () => [{}],
  computer_use: (ids) => [
    {},
    ...ids.flatMap((computerId) =>
      [{ named: "app" } as const, notesBundle, "Notes"].map((app) => ({
        code: "help()",
        computerId,
        app,
        readOnly: true,
      })),
    ),
  ],
  plugin_call: (ids) => ids.map((path) => ({ calls: { path, input: {} } })),
  // A program's Request is for running the program; a blocked tool inside fails with its own
  // reason without reaching the device. No narrower rule: the sweep only asks that a program
  // naming what is not lent reads as one naming what does not exist.
  plugin_execute: (ids) =>
    ids.map((path) => ({
      namespace: { named: "namespace" },
      code: `try { return await ${typeof path === "string" ? path : "tools.x.y"}({}); } catch (error) { return String(error); }`,
    })),
  plugin_resume: () => [{}],
  opensteer_task_create: () => [{}],
  opensteer_task_read: () => [{}],
  opensteer_task_queue: () => [{ action: "list" }],
  opensteer_automation_list: () => [{}],
  opensteer_automation_read: () => [{}],
  opensteer_task_send: () => [{}],
  opensteer_task_wait: () => [{}],
  opensteer_task_interrupt: () => [{}],
};

/** What a grant names: the Calendar plugin, and Notes on a device. */
export interface Naming {
  readonly calendar?: string;
  readonly notes?: { readonly device: string };
}

/** Names a connection is no longer listed: each reads as unknown, whatever it names. */
export const retired = [
  "tab_list",
  "tab_open",
  "computer_list",
  "computer_apps",
  "browser_profile_list",
  "plugin_search",
  "plugin_describe",
  "opensteer_plugin_list",
];

export function createConnectionShownHarness(
  databaseUrl: () => string,
  keep: <T extends { close(): Promise<void> }>(value: T) => T,
) {
  const database = {
    get url() {
      return databaseUrl();
    },
  };
  const tool = (name: string): LocalMcpTool => ({
    name,
    title: name,
    description: `${name} of the person's own.`,
    inputSchema: {
      type: "object",
      properties: Object.fromEntries(
        Object.keys(inputOf(name)).map((key) => [key, { type: "string" }]),
      ),
    },
    annotations: { readOnlyHint: name.startsWith("list_") },
  });
  /**
   * The Home's own computer, which homes a browser profile; Studio Mac with Calendar (a plugin)
   * and Notes (a Mac app), each allowed by the person, and Reminders, which nothing here names.
   */
  async function world() {
    // Public entries can share a device definition's ID (for example, apple-calendar).
    // Fix the public feed so every occurrence of a private fixture name is meaningful.
    const registry = keep(await pluginFixtureRegistry(undefined, pluginFixtureFiles(1)));
    const host = keep(
      await startMachineAccessWireHost(database!.url, {
        remoteAccess: true,
        manualRunner: true,
        pluginCatalog: { url: `${registry.origin}/catalog` },
        pluginEngine: {
          npmRegistry: registry.origin,
          selfOrigin: { origin: "https://api.fixture.invalid", address: registry.address },
        },
      }),
    );
    const caller = keep(
      await connectCallerMachine(host, {
        name: "Caller",
        token: host.hostingRunnerEnrollmentToken,
      }),
    );
    const computer = keep(await connectPluginMac(host));
    const mac = computer.deviceId;
    const callerDevice = await host.store.requireSelfDeviceId(caller.runnerId as never);
    const choose = (change: Parameters<typeof chooseAccess>[2]) =>
      chooseAccess(host.store.database, host.ownerId, change);
    const installCalendar = async () => {
      const { pluginId } = await computer.install({ tools: calendarTools.map(tool) });
      await setCalendar(pluginId, "allow");
      return pluginId;
    };
    const setCalendar = (pluginId: string, rule: "allow" | "ask" | "refuse") =>
      choose({
        kind: "plugin",
        pluginId,
        source: { kind: "device", deviceId: mac },
        rule,
        tools: { kind: "all" },
      });
    const calendar = await installCalendar();
    const { pluginId: reminders } = await computer.install({
      name: "Reminders",
      tools: [tool("list_reminder_lists")],
    });
    await choose({
      kind: "app",
      deviceId: mac,
      app: { bundleId: notesBundle, displayName: "Notes", teamId: null },
      rule: "allow",
    });
    const profileId = `bpr_${randomUUID()}`;
    await host.store.database
      .insertInto("browserProfiles")
      .values({
        id: profileId as never,
        ownerId: host.ownerId,
        homeRunnerId: caller.runnerId,
        name: "Work",
      } as never)
      .execute();
    const waitingRequests = () =>
      host.store.database
        .selectFrom("requests")
        .select("id")
        .where("status", "=", "pending")
        .execute();
    return {
      host,
      caller,
      computer,
      calendar,
      reminders,
      mac,
      callerDevice,
      profileId,
      choose,
      installCalendar,
      setCalendar,
      waitingRequests,
    };
  }

  const calendarGrant = (pluginId: string, access: "read" | "read-write" = "read-write") => ({
    kind: "plugin" as const,
    target: { kind: "installed" as const, pluginId },
    access,
  });
  const notesOn = (device: string) => ({
    ...macAppTarget(device, notesBundle, "Notes"),
    access: "read-write" as const,
  });
  const grantOf = (profileId: string, naming: Naming): AgentGrant =>
    ({
      scope: "selected",
      tasks: false,
      resources: [
        { kind: "browser-profile", profileId },
        ...(naming.notes ? [notesOn(naming.notes.device)] : []),
        ...(naming.calendar ? [calendarGrant(naming.calendar)] : []),
      ],
    }) as AgentGrant;
  /** Each id a grant names, and each id derived from one, with the placeholder it reads as. */
  const namedValues = (naming: Naming): Partial<Record<Named, string>> => ({
    ...(naming.calendar
      ? { calendar: naming.calendar, namespace: namespaceOf(naming.calendar) }
      : {}),
    ...(naming.notes
      ? {
          device: naming.notes.device,
          app: appId(naming.notes.device, notesBundle),
        }
      : {}),
  });
  /** A reply with what each grant names in its own ids read as the same placeholders. */
  const normalised = (reply: unknown, values: Partial<Record<Named, string>>, own: string) => {
    let text = JSON.stringify(reply) ?? "undefined";
    const replacements: [string, string][] = [
      ...Object.entries(values).map(([name, value]) => [value!, `<${name}>`] as [string, string]),
      [own, "<connection>"],
    ];
    for (const [value, placeholder] of replacements.sort((a, b) => b[0].length - a[0].length))
      text = text
        .replaceAll(value, placeholder)
        .replaceAll(JSON.stringify(value).slice(1, -1), placeholder);
    return (
      text
        .replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z/gu, "<time>")
        // What each call mints for itself: a task for the work and its operation.
        .replace(/\b(thr|aop|opr)_[0-9a-f-]{36}\b/gu, "<$1>")
    );
  };
  /** Where two replies first part, with a little of each around it. */
  const parting = (left: string, right: string) => {
    let at = 0;
    while (at < left.length && left[at] === right[at]) at++;
    return `\n  A: …${left.slice(Math.max(0, at - 120), at + 280)}\n  vs …${right.slice(Math.max(0, at - 120), at + 280)}`;
  };
  /** One call as the agent reads it: its reply, or what refused it. */
  const reply = (agent: Agent, tool: string, args: Args) =>
    agent.call(tool, args).catch((error: unknown) => ({
      refused: error instanceof Error ? error.message : String(error),
    }));
  /** The call's arguments with what each grant names resolved to that grant's own ids. */
  const resolve = (value: unknown, values: Partial<Record<Named, string>>): unknown => {
    if (Array.isArray(value)) return value.map((each) => resolve(each, values));
    if (value && typeof value === "object") {
      if ("named" in value && typeof value.named === "string") {
        const named = value as { named: Named; form?: (value: string) => string };
        const id = values[named.named] ?? `missing-${named.named}`;
        return named.form ? named.form(id) : id;
      }
      return Object.fromEntries(
        Object.entries(value).map(([key, each]) => [key, resolve(each, values)]),
      );
    }
    return value;
  };

  return {
    world,
    calendarGrant,
    notesOn,
    grantOf,
    namedValues,
    normalised,
    parting,
    reply,
    resolve,
  };
}

export type ConnectionShownWorld = Awaited<
  ReturnType<ReturnType<typeof createConnectionShownHarness>["world"]>
>;
