import { createHash } from "node:crypto";
import { discover, type DiscoverItem } from "@opensteer/agent-tools/discover";
import {
  browser_profile_list,
  computer_apps,
  computer_list,
  opensteer_plugin_list,
  opensteer_task_list,
  opensteer_task_read,
  plugin_describe,
  plugin_search,
  tab_list,
} from "@opensteer/agent-tools/tools";
import {
  hiddenTarget,
  hiddenTargetMessage,
  AgentOperationIdSchema,
  agentGrantToolFamilies,
  givenResources,
  BlockedSchema,
  BrowserProfileIdSchema,
  DeviceIdSchema,
  OpensteerError,
  ToolBlockedError,
  TabIdSchema,
  ThreadIdSchema,
  type Tab,
  type ToolFailureReceipt,
} from "@opensteer/core";
import { coveredPluginServers } from "@opensteer/database";
import { z } from "zod";
import { AgentOperationFailure } from "../../agent-work/agent-work-service.js";
import { asksWhenCalled } from "../../plugins/plugin-decision.js";
import { localToolPath } from "../../plugins/provider-names.js";

import type { TabService } from "../../tabs/tab-service.js";
import type { AgentCaller, ConnectionCaller } from "../agent-caller.js";
import { productToolOutput } from "../tool-output.js";
import type { AgentToolHandlers } from "./types.js";
import { createProfileCommand } from "./browser.js";

type DiscoverInput = z.output<typeof discover.input>;
type DiscoverCall = LookupCall<DiscoverInput>;
type LookupCall<Input> = {
  readonly caller: ConnectionCaller;
  readonly input: Input;
  readonly operationKey: string;
  readonly signal?: AbortSignal;
  readonly checkLive?: () => Promise<void>;
  readonly liveCaller?: () => Promise<AgentCaller>;
  readonly discoveryInput?: DiscoverInput;
  readonly discoveryTab?: (tab: Tab) => boolean;
};

type Lookups = Pick<
  Partial<AgentToolHandlers>,
  | "browser_profile_list"
  | "tab_list"
  | "computer_apps"
  | "computer_list"
  | "opensteer_plugin_list"
  | "plugin_search"
  | "plugin_describe"
  | "plugin_skills"
  | "opensteer_state"
  | "opensteer_task_create"
  | "opensteer_task_list"
  | "opensteer_task_read"
>;

const rootCursor = z.object({
  inventory: z.number().int().nonnegative().optional(),
  plugins: z.string().optional(),
  tasks: z.string().optional(),
});
const detailCursor = z.object({ after: z.string() });
const cursorEnvelope = z.tuple([z.string(), z.unknown()]);
const appAddress = z.tuple([DeviceIdSchema, z.string().min(1).max(255)]);
const phoneAppAddress = z.tuple([
  DeviceIdSchema,
  z.string().min(1).max(512),
  z.string().max(200),
  z.string().regex(/^\d{1,5}$/u),
]);
const documentAddress = z.tuple([
  z.string().min(1).max(63),
  z.string().min(1).max(256),
  z.string().min(1).max(256),
  z.string().min(1).max(256),
  z.string().min(1).max(256).optional(),
]);
const skillIndex = z.object({
  skills: z.array(z.object({ name: z.string(), version: z.string(), revision: z.string() })),
});
const skillDocument = z.object({ content: z.string(), files: z.array(z.string()) });
const receipt = discover.output.pick({
  operationId: true,
  status: true,
  next: true,
  requestId: true,
  summary: true,
  replayed: true,
});
type ReadReceipt = z.output<typeof receipt>;

function readOutcome(read: ReadReceipt) {
  if (read.replayed)
    return {
      ...read,
      next:
        read.next ?? "This is the stored receipt. Make a fresh discovery call for current items.",
    };
  return read.status && read.status !== "completed" ? read : undefined;
}

function recordedMissing(read: ReadReceipt) {
  if (!read.operationId) return unavailable();
  return {
    ...read,
    error: { code: "not_found" as const, message: hiddenTargetMessage, next: null },
  };
}
const inventoryPageSize = 50;

function unavailable(): never {
  throw hiddenTarget(hiddenTargetMessage, "not_found");
}

function encode(value: unknown): string {
  return Buffer.from(JSON.stringify(value)).toString("base64url");
}

function decode(value: string): unknown {
  try {
    return JSON.parse(Buffer.from(value, "base64url").toString("utf8"));
  } catch {
    return undefined;
  }
}

function itemUse(
  tool: DiscoverItem["use"]["tool"],
  argument: string,
  value: string,
  computerId?: string,
): DiscoverItem["use"] {
  return { tool, argument, value, ...(computerId ? { computerId } : {}) };
}

function address(id: string) {
  const profile = BrowserProfileIdSchema.safeParse(id);
  if (profile.success) return { kind: "browser-profile", id: profile.data } as const;
  const device = DeviceIdSchema.safeParse(id);
  if (device.success) return { kind: "device", id: device.data } as const;
  const task = ThreadIdSchema.safeParse(id);
  if (task.success) return { kind: "task", id: task.data } as const;
  if (id.length > 2048) return unavailable();
  if (id.startsWith("app:")) {
    const parsed = appAddress.safeParse(decode(id.slice(4)));
    if (parsed.success && id === "app:" + encode(parsed.data))
      return { kind: "app", id, computerId: parsed.data[0], bundleId: parsed.data[1] } as const;
    return unavailable();
  }
  if (id.startsWith("phone-app:")) {
    const parsed = phoneAppAddress.safeParse(decode(id.slice(10)));
    if (parsed.success && id === "phone-app:" + encode(parsed.data))
      return { kind: "phone-app", id, parts: parsed.data } as const;
    return unavailable();
  }
  if (id.startsWith("doc:")) {
    const parsed = documentAddress.safeParse(decode(id.slice(4)));
    if (parsed.success && id === "doc:" + encode(parsed.data))
      return { kind: "document", id, parts: parsed.data } as const;
    return unavailable();
  }
  const match = /^tools(?:\.([A-Za-z_$][\w$]*)|\["([A-Za-z0-9_-]+)"\])$/u.exec(id);
  const slug = match?.[1] ?? match?.[2];
  if (slug && slug.length <= 63 && localToolPath(slug) === id)
    return { kind: "plugin", id, slug } as const;
  if (id.startsWith("tools.") || id.startsWith("tools[")) {
    if (id.length <= 256 && /^tools(?:\.[A-Za-z_$][\w$]*|\["(?:[^"\\]|\\.)+"\]){2,}$/u.test(id))
      return { kind: "tool", id } as const;
    return unavailable();
  }
  const tab = TabIdSchema.safeParse(id);
  if (tab.success) return { kind: "tab", id: tab.data } as const;
  return unavailable();
}

function tabItem(
  tab: Pick<Tab, "tabId" | "kind" | "title" | "state"> &
    Partial<Pick<Tab, "computer" | "bundleId" | "groupId">>,
): DiscoverItem {
  const computer = tab.computer?.name;
  const use =
    tab.kind === "page"
      ? itemUse("browser_use", "tabId", tab.tabId)
      : tab.kind === "window" && tab.bundleId && tab.computer
        ? itemUse("computer_use", "app", tab.bundleId, tab.computer.computerId)
        : itemUse("discover", "id", tab.tabId);
  return {
    id: tab.tabId,
    kind: "tab",
    name: tab.title,
    ...(tab.groupId ? { groupId: tab.groupId } : {}),
    reachable: tab.state === "open",
    ...(computer ? { computer } : {}),
    untrusted: true,
    use,
  };
}

function taskItem(id: string, title: string | null, status: string): DiscoverItem {
  return {
    id,
    kind: "task",
    name: title ?? "Task",
    status,
    use: itemUse("opensteer_task_read", "taskId", id),
  };
}

function documentItem(parts: z.output<typeof documentAddress>): DiscoverItem {
  const id = "doc:" + encode(parts);
  return {
    id,
    kind: "document",
    name: parts[4] ?? parts[1],
    revision: parts[3],
    untrusted: true,
    use: itemUse("discover", "id", id),
  };
}

function toolItem(path: string, description: string): DiscoverItem {
  return {
    id: path,
    kind: "tool",
    name: path,
    description,
    untrusted: true,
    use: itemUse("plugin_call", "calls.path", path),
  };
}

export function discoverHandler(
  lookups: Lookups,
  sources: {
    readonly tabs: Pick<TabService, "project">;
    readonly canStartTask?: (caller: ConnectionCaller) => Promise<boolean>;
  },
) {
  async function emptyDiscoveryNext(caller: ConnectionCaller): Promise<string> {
    const { grant } = caller;
    if (grant.scope === "everything")
      return `This Home has nothing set up yet. opensteer_command ${createProfileCommand} creates a browser profile. opensteer_commands lists what else can be set up.`;
    const hasResources = givenResources(grant).length > 0;
    if (!grant.tasks)
      return hasResources
        ? "Nothing shared with you can be used here right now. Check again later, or ask the person to look in Opensteer."
        : "Nothing is listed here yet. The person decides what to share, in Opensteer under Settings → Agents.";

    const message = hasResources
      ? "No browser, app or plugin shared with you can be used here right now. Check again later, or ask the person to look in Opensteer."
      : "No browser, app or plugin is listed here.";
    if (!lookups.opensteer_task_create || !sources.canStartTask) return message;
    if (!(await sources.canStartTask(caller)))
      return `${message} No computer can run tasks right now.`;
    return `${message} You can start tasks with opensteer_task_create.`;
  }

  return async (call: DiscoverCall): Promise<z.output<typeof discover.output>> => {
    // A recorded read's receipt stays with whatever this call returns, a later refusal included.
    let recorded: ToolFailureReceipt | undefined;
    const remember = (read: ReadReceipt) => {
      if (read.operationId)
        recorded = { operationId: AgentOperationIdSchema.parse(read.operationId) };
      return read;
    };
    try {
      return await discoverFor(call, remember);
    } catch (error) {
      if (!recorded || error instanceof AgentOperationFailure) throw error;
      throw new AgentOperationFailure(error, recorded);
    }
  };
  async function discoverFor(
    call: DiscoverCall,
    remember: (read: ReadReceipt) => ReadReceipt,
  ): Promise<z.output<typeof discover.output>> {
    const { id, query, cursor } = call.input;
    const target = id === undefined ? null : address(id);
    // One live check per call; every lookup of this call uses the caller it returned.
    let live: Promise<ConnectionCaller> | undefined;
    const currentCaller = () =>
      (live ??= (async () => {
        if (!call.liveCaller) {
          await call.checkLive?.();
          return call.caller;
        }
        const caller = await call.liveCaller();
        if (caller.kind !== "connection" || caller.connectionId !== call.caller.connectionId)
          return unavailable();
        return caller;
      })());
    const current = await currentCaller();
    const { grant } = current;
    const families = new Set(agentGrantToolFamilies(grant));
    if (coveredPluginServers(grant).length) families.add("plugins");
    const scope = createHash("sha256")
      .update(JSON.stringify([call.caller.connectionId, id, query]))
      .digest("base64url");
    function cursorPosition() {
      if (cursor === undefined) return undefined;
      const decoded = cursorEnvelope.safeParse(
        cursor.length > 0 && cursor.length <= 4096 ? decode(cursor) : undefined,
      );
      if (!decoded.success || decoded.data[0] !== scope)
        throw new OpensteerError({
          code: "bad_request",
          message: "Use the cursor with the same discover arguments.",
        });
      return decoded.data[1];
    }
    function detailPosition() {
      const position = cursorPosition();
      return position === undefined ? undefined : detailCursor.parse(position).after;
    }
    function recordedCursorError(read: ReadReceipt) {
      try {
        detailPosition();
        return undefined;
      } catch (cause) {
        if (!read.operationId) throw cause;
        return {
          ...read,
          error: {
            code: "invalid_input" as const,
            message: "Use the cursor with the same discover arguments.",
            next: null,
          },
        };
      }
    }
    const next = (value: unknown) => encode([scope, value]);
    const matches = (name: string) => !query || name.toLowerCase().includes(query.toLowerCase());

    async function lookup<Input, Output>(
      handler: ((call: LookupCall<Input>) => Promise<unknown>) | undefined,
      input: Input,
      output: z.ZodType<Output>,
      project = (value: unknown) => value,
      discoveryTab?: (tab: Tab) => boolean,
    ): Promise<Output> {
      if (!handler) return unavailable();
      try {
        const caller = await currentCaller();
        return output.parse(
          project(
            await handler({
              ...call,
              caller,
              input,
              discoveryInput: call.input,
              ...(discoveryTab ? { discoveryTab } : {}),
            }),
          ),
        );
      } catch (error) {
        if (error instanceof AgentOperationFailure) throw error;
        const cause = error;
        if (
          cause instanceof OpensteerError &&
          (cause.code === "not_found" || cause.reason === "target-unavailable")
        )
          return unavailable();
        throw error;
      }
    }

    const profiles = async () =>
      (await lookup(lookups.browser_profile_list, {}, browser_profile_list.output)).profiles.map(
        ({ id: profileId, name, home }): DiscoverItem => ({
          id: profileId,
          kind: "browser-profile",
          name,
          reachable: home?.reachable ?? false,
          ...(home?.name ? { computer: home.name } : {}),
          use: itemUse("browser_use", "profileId", profileId),
        }),
      );
    const cachedTabs = async () =>
      (await sources.tabs.project({ kind: "connection", caller: await currentCaller() })).tabs;
    const computers = (input: z.input<typeof computer_apps.input> = {}) =>
      lookup(
        lookups.computer_apps,
        computer_apps.input.parse(input),
        computer_apps.output.extend({ replayed: receipt.shape.replayed }),
      );
    const appItem = (
      computerId: string,
      computer: string,
      app: {
        bundleId: string;
        name: string;
        access?: "read" | "read-write" | undefined;
        blocked?: DiscoverItem["blocked"];
      },
    ): DiscoverItem => ({
      id: "app:" + encode([computerId, app.bundleId]),
      kind: "app",
      name: app.name,
      computer,
      reachable: app.access !== undefined && !app.blocked,
      ...(app.access ? { access: app.access === "read" ? "read-only" : "read-write" } : {}),
      // What keeps it, as a call to it says it (the device's own refusal first).
      ...(app.blocked ? { blocked: app.blocked } : {}),
      untrusted: true,
      use: itemUse("computer_use", "app", app.bundleId, computerId),
    });
    let phoneDisplays: Promise<Map<string, NonNullable<DiscoverItem["phoneSetup"]>>> | undefined;
    async function readPhoneDisplays() {
      const displays = new Map<string, NonNullable<DiscoverItem["phoneSetup"]>>();
      if (!lookups.computer_list) return displays;
      let cursor: string | null = null;
      do {
        const page: z.output<typeof computer_list.output> = await lookup(
          lookups.computer_list,
          { cursor: cursor ?? undefined },
          computer_list.output,
        );
        for (const row of page.computers)
          if (row.phoneDisplay) displays.set(row.computerId, row.phoneDisplay.setup);
        cursor = page.nextCursor;
      } while (cursor);
      return displays;
    }
    const phoneItem = async (phone: {
      computerId: string;
      name: string;
      definitionId: string;
      access?: "read" | "read-write" | undefined;
      blocked?: DiscoverItem["blocked"];
    }): Promise<DiscoverItem> => {
      const phoneSetup =
        phone.definitionId === "iphone-screen"
          ? (await (phoneDisplays ??= readPhoneDisplays())).get(phone.computerId)
          : undefined;
      return {
        id: phone.computerId,
        kind: "phone",
        ...(phoneSetup ? { phoneSetup } : {}),
        name: phone.name,
        reachable: phone.access !== undefined && !phone.blocked,
        ...(phone.access ? { access: phone.access === "read" ? "read-only" : "read-write" } : {}),
        ...(phone.blocked ? { blocked: phone.blocked } : {}),
        use: itemUse("computer_use", "computerId", phone.computerId),
      };
    };
    const pluginPage = async (after?: string) => {
      if (!lookups.opensteer_plugin_list)
        return { items: [], cursor: null, pluginsUnavailable: false, local: new Set<string>() };
      const result = await lookup(
        lookups.opensteer_plugin_list,
        { cursor: after },
        opensteer_plugin_list.output,
      );
      const plugins = result.plugins.flatMap((plugin) => {
        const { server, slug } = plugin;
        const places = server?.installations ?? [];
        // On several computers each copy is called, given and kept from the agent by itself.
        const copies = places.flatMap(({ slug, blocked, ...place }) =>
          slug === undefined
            ? []
            : [
                {
                  ...plugin,
                  slug,
                  access: place.access ?? plugin.access,
                  blocked,
                  status: blocked && !asksWhenCalled(blocked) ? "unavailable" : "active",
                  links: [],
                  computer: place.name,
                  place,
                  serverOnly: true,
                },
              ],
        );
        // A plugin with only a page has no tools to discover.
        if (slug === null) return copies;
        const place = places.length === 1 && !copies.length ? places[0] : undefined;
        const serverOnly = server !== null && plugin.toolCount !== undefined;
        return [{ ...plugin, slug, place, serverOnly }, ...copies];
      });
      return {
        items: [...plugins, ...result.local].map((plugin): DiscoverItem => {
          const pluginId = localToolPath(plugin.slug);
          const readiness = "status" in plugin ? plugin : undefined;
          // Only a targeted read includes the command IDs. The plugin listing
          // already restricted links to what this caller can name.
          const detail =
            target?.kind === "plugin" && target.id === pluginId && "versions" in plugin
              ? plugin
              : null;
          const accounts =
            detail && "links" in detail
              ? detail.links.flatMap((link) =>
                  link.scope === "user" && link.access && link.account
                    ? [
                        {
                          accountId: link.account,
                          requirement: link.requirement,
                          access: link.access,
                          ...(link.label ? { label: link.label } : {}),
                          ...(link.blocked ? { blocked: link.blocked } : {}),
                        },
                      ]
                    : [],
                )
              : [];
          return {
            id: pluginId,
            kind: "plugin",
            name: plugin.name,
            ...("computer" in plugin ? { computer: plugin.computer } : {}),
            ...(detail
              ? {
                  pluginId: detail.id,
                  ...("requirements" in detail ? { requirements: detail.requirements } : {}),
                  ...(detail.place
                    ? { computer: detail.place.name, computerId: detail.place.deviceId }
                    : {}),
                }
              : {}),
            ...(accounts.length ? { accounts } : {}),
            access: plugin.access === "all" ? "read-write" : "read-only",
            ...(readiness ? { reachable: readiness.status === "active" } : {}),
            // What keeps it, as a call to it says it.
            ...(plugin.blocked ? { blocked: plugin.blocked } : {}),
            untrusted: true,
            use: itemUse("discover", "id", pluginId),
          };
        }),
        cursor: result.cursor ?? null,
        // Only a server's own tools: there is no sandbox to ask for skills.
        local: new Set(
          [...plugins.filter(({ serverOnly }) => serverOnly), ...result.local].map(({ slug }) =>
            localToolPath(slug),
          ),
        ),
        pluginsUnavailable: result.pluginsUnavailable === true,
      };
    };
    const findPlugin = async (pluginId: string) => {
      let after: string | undefined;
      do {
        const page = await pluginPage(after);
        const found = page.items.find((item) => item.id === pluginId);
        if (found) return { item: found, serverOnly: page.local.has(pluginId) };
        after = page.cursor ?? undefined;
      } while (after);
      return unavailable();
    };
    const taskPage = async (after?: string, parentTaskId?: z.output<typeof ThreadIdSchema>) => {
      const result = await lookup(
        lookups.opensteer_task_list,
        opensteer_task_list.input.parse({ cursor: after, query, parentTaskId }),
        opensteer_task_list.output,
        productToolOutput,
      );
      return {
        items: result.tasks.map((task) =>
          taskItem(task.id, task.title, task.taskStatus ?? task.status),
        ),
        cursor: result.nextCursor,
      };
    };
    const details = (items: DiscoverItem[], after: string | null = null, item?: DiscoverItem) => ({
      ...(item ? { item } : {}),
      items,
      nextCursor: after === null ? null : next({ after }),
    });

    if (!target) {
      const position = cursorPosition();
      const index =
        position === undefined
          ? { inventory: 0, plugins: "", tasks: "" }
          : rootCursor.parse(position);
      const [browser, devices, plugins, tasks] = await Promise.all([
        index.inventory !== undefined && families.has("browser") ? profiles() : [],
        index.inventory !== undefined && families.has("computer") ? computers() : undefined,
        index.plugins !== undefined && families.has("plugins")
          ? pluginPage(index.plugins || undefined)
          : undefined,
        index.tasks !== undefined && families.has("tasks")
          ? taskPage(index.tasks || undefined)
          : undefined,
      ]);
      const all = [
        ...browser,
        ...(devices?.computers ?? []).flatMap((computer) =>
          computer.apps.map((app) => appItem(computer.computerId, computer.name, app)),
        ),
        ...(await Promise.all((devices?.phones ?? []).map(phoneItem))),
      ].filter((entry) => matches(entry.name));
      const start = index.inventory ?? 0;
      const end = start + inventoryPageSize;
      const following = {
        ...(end < all.length ? { inventory: end } : {}),
        ...(plugins?.cursor ? { plugins: plugins.cursor } : {}),
        ...(tasks?.cursor ? { tasks: tasks.cursor } : {}),
      };
      const items = [
        ...all.slice(start, end),
        ...(plugins?.items.filter((entry) => matches(entry.name)) ?? []),
        ...(tasks?.items ?? []),
      ];
      // Nothing at all, asked for nothing in particular: say what is true and what can be done.
      const empty = position === undefined && items.length === 0 && !Object.keys(following).length;
      return {
        items,
        nextCursor: Object.keys(following).length ? next(following) : null,
        ...(plugins?.pluginsUnavailable
          ? { next: "Results are incomplete. Installed plugins are currently unavailable." }
          : empty
            ? { next: query ? "No shared items matched." : await emptyDiscoveryNext(current) }
            : {}),
      };
    }

    if (target.kind === "browser-profile" || target.kind === "tab") {
      if (target.kind !== "tab" && !families.has("browser")) return unavailable();
      if (target.kind === "tab" && !families.has("browser") && !families.has("computer"))
        return unavailable();
      const item =
        target.kind === "browser-profile"
          ? (await profiles()).find((entry) => entry.id === target.id)
          : (await cachedTabs()).filter((tab) => tab.tabId === target.id).map(tabItem)[0];
      if (!item) return unavailable();
      const page = await lookup(
        lookups.tab_list,
        tab_list.input.parse({
          ...(target.kind === "tab" ? {} : { kind: "page", query }),
          cursor: detailPosition(),
        }),
        tab_list.output.extend({ replayed: receipt.shape.replayed }),
        undefined,
        (tab) => {
          if (target.kind === "tab") return tab.tabId === target.id;
          return tab.profile?.profileId === target.id;
        },
      );
      const read = remember(receipt.parse(page));
      const outcome = readOutcome(read);
      if (outcome) return outcome;
      const found = page.tabs ?? [];
      if (target.kind === "tab")
        return found[0]
          ? { ...details([], null, tabItem(found[0])), ...read }
          : recordedMissing(read);
      return { ...details(found.map(tabItem), page.nextCursor ?? null, item), ...read };
    }

    if (target.kind === "device" || target.kind === "app" || target.kind === "phone-app") {
      if (!families.has("computer")) return unavailable();
      const deviceId =
        target.kind === "device"
          ? target.id
          : target.kind === "app"
            ? target.computerId
            : target.parts[0];
      const inventory = await computers();
      const machine = inventory.computers?.find((computer) => computer.computerId === deviceId);
      const phone = inventory.phones?.find((candidate) => candidate.computerId === deviceId);
      if (!machine && !phone) return unavailable();
      const phoneApp = (id: string, name: string, search: string, page: string): DiscoverItem => ({
        id: "phone-app:" + encode([deviceId, id, search, page]),
        kind: "app",
        name,
        computer: phone?.name,
        appId: id,
        untrusted: true,
        use: itemUse("computer_use", "computerId", deviceId),
      });
      if (target.kind === "phone-app") {
        if (!phone) return unavailable();
        const [, appId, search, offset] = target.parts;
        const page = await computers({ computerId: deviceId, query: search, cursor: offset });
        const read = remember(receipt.parse(page));
        const outcome = readOutcome(read);
        if (outcome) return outcome;
        const app = page.apps?.find((entry) => entry.appId === appId);
        if (!app) return recordedMissing(read);
        const cursorError = recordedCursorError(read);
        if (cursorError) return cursorError;
        return { ...details([], null, phoneApp(app.appId, app.label, search, offset)), ...read };
      }
      if (target.kind === "app") {
        if (!machine) return unavailable();
        const cached = machine.apps.find((app) => app.bundleId === target.bundleId);
        const page = cached
          ? undefined
          : await computers({ computerId: deviceId, query: target.bundleId.slice(0, 240) });
        const read = page && remember(receipt.parse(page));
        const outcome = read && readOutcome(read);
        if (outcome) return outcome;
        const app =
          cached ?? page?.computer?.apps.find((entry) => entry.bundleId === target.bundleId);
        if (!app) return read ? recordedMissing(read) : unavailable();
        const cursorError = read && recordedCursorError(read);
        if (cursorError) return cursorError;
        const after = detailPosition();
        const item = appItem(deviceId, machine.name, app);
        const windows = (await cachedTabs()).filter(
          (tab) =>
            tab.kind === "window" &&
            tab.computer.computerId === deviceId &&
            tab.bundleId === app.bundleId &&
            matches(tab.title),
        );
        const offset = Number(after ?? "0");
        const limit = offset + inventoryPageSize;
        return {
          ...details(
            windows.slice(offset, limit).map(tabItem),
            limit < windows.length ? String(limit) : null,
            item,
          ),
          ...(page ? receipt.parse(page) : {}),
        };
      }
      const after = detailPosition();
      const item: DiscoverItem = phone
        ? await phoneItem(phone)
        : {
            id: deviceId,
            kind: "device",
            name: machine!.name,
            use: itemUse("discover", "id", deviceId),
          };
      const windows =
        machine && !after?.startsWith("apps:")
          ? (await cachedTabs()).filter(
              (tab) =>
                tab.kind === "window" && tab.computer.computerId === deviceId && matches(tab.title),
            )
          : [];
      const start = machine && after?.startsWith("windows:") ? Number(after.slice(8)) : 0;
      const windowPage = windows.slice(start, start + inventoryPageSize);
      const end = start + windowPage.length;
      if (windowPage.length === inventoryPageSize)
        return details(
          windowPage.map(tabItem),
          end < windows.length ? `windows:${end}` : "apps:0",
          item,
        );

      const offset = machine ? (after?.startsWith("apps:") ? after.slice(5) : undefined) : after;
      const page = await computers({
        computerId: deviceId,
        ...(query ? { query } : {}),
        ...(offset ? { cursor: offset } : {}),
        ...(machine && windowPage.length ? { limit: inventoryPageSize - windowPage.length } : {}),
      });
      const read = remember(receipt.parse(page));
      const outcome = readOutcome(read);
      if (outcome) return outcome;
      const apps = phone
        ? (page.apps ?? []).map((app) => phoneApp(app.appId, app.label, query ?? "", offset ?? "0"))
        : (page.computer?.apps ?? []).map((entry) => appItem(deviceId, machine!.name, entry));
      return {
        ...details(
          [...windowPage.map(tabItem), ...apps],
          page.nextCursor ? (machine ? `apps:${page.nextCursor}` : page.nextCursor) : null,
          item,
        ),
        ...read,
      };
    }

    if (target.kind === "task") {
      if (!families.has("tasks")) return unavailable();
      const read = await lookup(
        lookups.opensteer_task_read,
        opensteer_task_read.input.parse({ taskId: target.id, limit: 1, runLimit: 1 }),
        z.object({ task: z.object({ title: z.string().nullable(), status: z.string() }) }),
        productToolOutput,
      );
      const page = await taskPage(detailPosition(), target.id);
      return details(
        page.items,
        page.cursor,
        taskItem(target.id, read.task.title, read.task.status),
      );
    }

    if (!families.has("plugins")) return unavailable();
    if (target.kind === "tool") {
      const found = await lookup(
        lookups.plugin_describe,
        { paths: [target.id] },
        plugin_describe.output,
      );
      const tool = found.items.find((entry) => entry.path === target.id);
      // What the grant does not hold is already left out; what remains blocked is there and says
      // why, as a call to it does: its own reason, else its app's.
      if (!tool) {
        const unread = found.unavailableApps?.[0]?.blocked;
        if (unread) throw new ToolBlockedError(unread);
        return unavailable();
      }
      const blocked = tool.blocked ?? appBlocked(found.namespaces);
      detailPosition();
      return details([], null, {
        ...toolItem(tool.path, tool.description),
        ...(tool.signature ? { signature: tool.signature } : {}),
        ...(blocked ? { blocked, use: itemUse("discover", "id", target.id) } : {}),
      });
    }
    if (target.kind === "document") {
      const [slug, name, version, revision, file] = target.parts;
      if ((await findPlugin(localToolPath(slug))).serverOnly) return unavailable();
      const index = await lookup(lookups.plugin_skills, { app: slug }, skillIndex);
      if (
        !index.skills.some(
          (skill) =>
            skill.name === name && skill.version === version && skill.revision === revision,
        )
      )
        return unavailable();
      const document = await lookup(
        lookups.plugin_skills,
        { app: slug, name, version, revision },
        skillDocument,
      );
      if (file && !document.files.includes(file)) return unavailable();
      const content = file
        ? await lookup(
            lookups.plugin_skills,
            { app: slug, name, version, revision, file },
            skillDocument,
          )
        : document;
      detailPosition();
      const references = file
        ? []
        : document.files
            .filter(matches)
            .map((path) => documentItem([slug, name, version, revision, path]));
      return details(references, null, { ...documentItem(target.parts), text: content.content });
    }

    const { item, serverOnly } = await findPlugin(target.id);
    const after = detailPosition();
    const result = await lookup(
      lookups.plugin_search,
      {
        namespace: target.slug,
        limit: 25,
        ...(after ? { offset: Number(after) } : {}),
        ...(query ? { query } : {}),
      },
      plugin_search.output,
    );
    // A tool says what keeps it: its own reason, else its app's (said once on the namespace), as
    // a call to it does; it is not offered to plugin_call while it cannot run. One that asks first
    // is: calling it is what asks the person.
    const ofApp = appBlocked(result.namespaces ?? []);
    const tools = result.items.map(({ path, description, input, blocked }): DiscoverItem => {
      const reason = blocked ?? ofApp;
      return {
        ...toolItem(path, description),
        ...(input ? { input } : {}),
        ...(reason ? { blocked: reason } : {}),
        ...(reason && !asksWhenCalled(reason) ? { use: itemUse("discover", "id", target.id) } : {}),
      };
    });
    // Skills are decoded with the app's own account selection. An unavailable
    // app can still describe its target and what the caller can do to unblock it.
    const documents =
      after || serverOnly || item.reachable === false || item.blocked
        ? []
        : (await lookup(lookups.plugin_skills, { app: target.slug }, skillIndex)).skills
            .filter(({ name }) => matches(name))
            .map(({ name, version, revision }) =>
              documentItem([target.slug, name, version, revision]),
            );
    // A plugin whose tools could not be read has none to show, which is not that it has none.
    const unread = tools.length || item.blocked ? undefined : result.unavailableApps?.[0]?.blocked;
    return details(
      [...tools, ...documents],
      result.next?.offset === undefined ? null : String(result.next.offset),
      unread ? { ...item, reachable: false, blocked: unread } : item,
    );
  }
}

/** What keeps an app's tools from running, said once on its namespace, as the call says it. */
function appBlocked(namespaces: readonly Record<string, unknown>[]) {
  for (const namespace of namespaces) {
    const blocked = BlockedSchema.safeParse(namespace.blocked);
    if (blocked.success) return blocked.data;
  }
  return undefined;
}
