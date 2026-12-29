import { DeviceToolHandlers } from "./devices.js";
import {
  agentToolFailureResult,
  agentTools,
  connectionToolSchema,
  toolsFor,
} from "@opensteer/agent-tools";
import { discover } from "@opensteer/agent-tools/discover";
import {
  hiddenTargetMessage,
  agentGrantAccess,
  createId,
  OpensteerError,
  TabGroupIdSchema,
  TabIdSchema,
  type Tab,
} from "@opensteer/core";
import { describe, expect, it, vi } from "vitest";
import type { z } from "zod";
import { AgentOperationFailure } from "../../agent-work/agent-work-service.js";
import { pluginAsksFirst } from "../../plugins/plugin-decision.js";
import type { ConnectionCaller } from "../agent-caller.js";
import { agentToolFailure } from "../agent-tool-failure.js";
import { discoverHandler } from "./discover.js";
import type { ToolCall } from "./types.js";

const browserId = createId("browserProfile");
const groupId = TabGroupIdSchema.parse("tgp_71492349-fbef-4fd5-847c-f3a9860cc031");
const macId = createId("device");
const phoneId = createId("device");
const taskId = createId("thread");
const childId = createId("thread");
const operationId = createId("agentOperation");
const time = "2026-11-20T12:00:00.000Z";
const discoverConnection = createId("agentConnection");
const connection: ConnectionCaller = {
  kind: "connection",
  connectionId: discoverConnection,
  key: `connection:${discoverConnection}`,
  userId: createId("user"),
  accessMode: "full-access",
  grantRevision: 1,
  grant: { scope: "everything" },
};

function fixture(
  visible = true,
  windows = 1,
  project?: () => Promise<{ tabs: Tab[]; layout: { revision: number; items: [] } }>,
  pluginsUnavailable = false,
  asks = false,
) {
  const computer = { computerId: macId, name: "Studio" };
  const common = {
    tabId: TabIdSchema.parse("tab_profile"),
    title: "An untrusted title",
    computer,
    state: "open",
    groupId: null,
    openedBy: "person",
    usedBy: [],
    createdAt: time,
    updatedAt: time,
  } as const;
  const page: Tab = {
    ...common,
    groupId,
    usedBy: [],
    kind: "page",
    profile: { profileId: browserId, name: "Research" },
    url: "https://example.test/",
  };
  const window: Tab = {
    ...common,
    usedBy: [],
    kind: "window",
    tabId: TabIdSchema.parse("tab_window"),
    appName: "Notes",
    bundleId: "com.apple.Notes",
  };
  const tabs = visible
    ? [
        page,
        ...Array.from({ length: windows }, (_, index) =>
          index ? { ...window, tabId: TabIdSchema.parse(`tab_window_${index}`) } : window,
        ),
      ]
    : [];
  const tabList = vi.fn<import("./types.js").AgentToolHandlers["tab_list"]>(
    async ({ discoveryTab }) => ({
      tabs: discoveryTab ? tabs.filter(discoveryTab) : tabs,
      groups: [],
      nextCursor: null,
      status: "completed",
      operationId,
    }),
  );
  const app = { name: "Notes", bundleId: "com.apple.Notes", access: "read" };
  const installed = { appId: "installed-app", label: "Phone Notes" };
  const computerApps = vi.fn<import("./types.js").AgentToolHandlers["computer_apps"]>(
    async ({ input }) =>
      input.computerId === phoneId && visible
        ? {
            apps: [installed],
            total: 1,
            nextCursor: null,
            status: "completed",
            operationId,
          }
        : input.computerId === macId && visible
          ? { computer: { ...computer, apps: [app] }, nextCursor: null }
          : {
              computers: visible ? [{ ...computer, apps: [app] }] : [],
              phones: visible
                ? [
                    {
                      computerId: phoneId,
                      name: "Phone",
                      definitionId: "android-phone",
                      access: "read-write",
                    },
                  ]
                : [],
            },
  );
  const taskList = vi.fn(async ({ input }: ToolCall<"opensteer_task_list">) => ({
    threads: !visible
      ? []
      : [
          {
            id: input.parentTaskId ? childId : taskId,
            title: input.parentTaskId ? "Delegated work" : "Latest task",
            status: "idle",
            taskStatus: null,
            pendingRequests: 0,
            assignmentId: null,
            parentThreadId: input.parentTaskId ?? null,
            updatedAt: time,
          },
        ],
    hasMore: false,
    nextBefore: null,
  }));
  const plugin = {
    ...(asks ? { blocked: pluginAsksFirst } : {}),
    id: "plg-test",
    name: "Calendar",
    slug: "calendar" as string | null,
    version: 1,
    hasPage: false,
    server: null,
    versions: [],
    versionCount: 1,
    requirements: {},
    access: "read-only",
    links: [
      {
        account: "acc_work",
        requirement: "calendar",
        scope: "user",
        label: "Work",
        access: "read",
      },
    ],
    status: "active",
  };
  const pluginTool = {
    path: "tools.calendar.read",
    description: "Read events",
    input: "{limit:number}",
  };
  const instruction = { name: "Guide", version: "version", revision: "revision" };
  const canStartTask = vi
    .fn<(caller: ConnectionCaller) => Promise<boolean>>()
    .mockResolvedValue(true);
  const advertisedOnly = async () => {
    throw new Error("Discovery only names this tool.");
  };
  const handler = discoverHandler(
    {
      opensteer_task_create: advertisedOnly,
      opensteer_state: advertisedOnly,
      browser_profile_list: async ({ caller }) => ({
        profiles:
          visible &&
          caller.kind === "connection" &&
          agentGrantAccess(caller.grant, { kind: "browser-profile", profileId: browserId })
            ? [{ id: browserId, name: "Research", home: { reachable: true } }]
            : [],
        sites: [{ site: "https://not-part-of-discovery.test" }],
      }),
      tab_list: tabList,
      computer_apps: computerApps,
      opensteer_plugin_list: async () => ({
        local: [],
        plugins: visible && !pluginsUnavailable ? [plugin] : [],
        cursor: null,
        ...(pluginsUnavailable ? { pluginsUnavailable: true as const } : {}),
      }),
      plugin_search: async () => ({
        items: visible ? [pluginTool] : [],
        namespaces: asks ? [{ namespace: "calendar", blocked: pluginAsksFirst }] : [],
        remaining: 0,
        next: null,
      }),
      plugin_describe: async ({ input }) => ({
        items:
          visible && input.paths.includes(pluginTool.path)
            ? [{ ...pluginTool, signature: "(args: {limit:number}) => Event[]" }]
            : [],
        namespaces: [],
        missing: [],
      }),
      plugin_skills: async ({ input }) =>
        input.name
          ? { content: input.file ? "Reference text" : "Instruction text", files: ["guide.md"] }
          : { skills: visible ? [instruction] : [] },
      opensteer_task_list: taskList,
      opensteer_task_read: async ({ input }) => {
        if (!visible || input.taskId !== taskId)
          throw new OpensteerError({
            code: "forbidden",
            message: "private task lookup",
            reason: "target-unavailable",
            next: "Do not show this",
          });
        return { thread: { title: "Latest task", status: "idle" } };
      },
    },
    {
      canStartTask,
      tabs: { project: project ?? (async () => ({ tabs, layout: { revision: 0, items: [] } })) },
    },
  );
  const read = (
    input: z.input<typeof discover.input> = {},
    caller = connection,
    liveCaller?: () => Promise<ConnectionCaller>,
  ) =>
    handler({
      caller,
      input: discover.input.parse(input),
      operationKey: "discover-call",
      ...(liveCaller ? { liveCaller } : {}),
    });
  return { read, tabList, computerApps, taskList, plugin, canStartTask };
}

describe("discover before registration", () => {
  it("keeps the rest of discovery available when installed plugins cannot be listed", async () => {
    const { read } = fixture(true, 1, undefined, true);
    const result = await read();
    expect(result.items?.map(({ kind }) => kind)).toEqual([
      "browser-profile",
      "app",
      "phone",
      "task",
    ]);
    expect(result.next).toBe(
      "Results are incomplete. Installed plugins are currently unavailable.",
    );
    const browserOnly = await read(
      {},
      {
        ...connection,
        grant: {
          scope: "selected",
          tasks: false,
          resources: [{ kind: "browser-profile", profileId: browserId }],
        },
      },
    );
    expect(browserOnly).not.toHaveProperty("next");
  });

  it("lists authorized choices with reusable IDs, smallest hints and no cached receipt", async () => {
    const { read, tabList } = fixture();
    const result = await read();
    expect(result.items!.map(({ kind }) => kind)).toEqual([
      "browser-profile",
      "app",
      "phone",
      "plugin",
      "task",
    ]);
    expect(result.items![0]).toMatchObject({
      id: browserId,
      use: { tool: "browser_use", argument: "profileId", value: browserId },
    });
    expect(result.items![3]).toMatchObject({ access: "read-only", id: "tools.calendar" });
    expect(result).not.toHaveProperty("taskId");
    expect(result).not.toHaveProperty("operationId");
    expect(JSON.stringify(result)).not.toContain("not-part-of-discovery");
    expect(tabList).not.toHaveBeenCalled();
  });

  const profile = { kind: "browser-profile", profileId: browserId } as const;
  const guest = { kind: "guest-browser", deviceId: macId } as const;
  const phoneScreen = {
    kind: "device-thing",
    deviceId: phoneId,
    thing: "screen",
    access: "read",
  } as const;
  const nothingUsable =
    "Nothing shared with you can be used here right now. Check again later, or ask the person to look in Opensteer.";
  const tasksOnly =
    "No browser, app or plugin is listed here. You can start tasks with opensteer_task_create.";
  const shared =
    "No browser, app or plugin shared with you can be used here right now. Check again later, or ask the person to look in Opensteer.";
  const withTasks = `${shared} You can start tasks with opensteer_task_create.`;
  const noComputer = `${shared} No computer can run tasks right now.`;
  const nothingListed =
    "Nothing is listed here yet. The person decides what to share, in Opensteer under Settings → Agents.";

  it.each([
    { resources: [profile], tasks: false, next: nothingUsable },
    { resources: [guest], tasks: false, next: nothingUsable },
    { resources: [guest], tasks: true, next: withTasks },
    { resources: [phoneScreen], tasks: true, next: withTasks },
    { resources: [{ kind: "device", deviceId: macId } as const], tasks: true, next: withTasks },
    {
      resources: [{ kind: "device", deviceId: macId } as const],
      tasks: false,
      next: nothingUsable,
    },
    { resources: [profile], tasks: true, next: withTasks },
    { resources: [], tasks: true, next: tasksOnly },
    { resources: [], tasks: false, next: nothingListed },
  ])(
    "describes an empty selection for $resources and tasks=$tasks",
    async ({ resources, tasks, next }) => {
      const caller: ConnectionCaller = {
        ...connection,
        grant: { scope: "selected", tasks, resources },
      };
      expect(toolsFor(caller).some(({ name }) => name === "opensteer_task_create")).toBe(tasks);
      const { read, canStartTask } = fixture(false);
      expect(await read({}, connection, async () => caller)).toEqual({
        items: [],
        nextCursor: null,
        next,
      });
      if (tasks) expect(canStartTask).toHaveBeenCalledExactlyOnceWith(caller);
      else expect(canStartTask).not.toHaveBeenCalled();
    },
  );

  it("checks whether a computer can take a task each time the list is empty", async () => {
    const { read, canStartTask } = fixture(false);
    const caller: ConnectionCaller = {
      ...connection,
      grant: { scope: "selected", tasks: true, resources: [{ kind: "device", deviceId: macId }] },
    };
    canStartTask.mockResolvedValueOnce(false);
    expect(await read({}, caller)).toEqual({ items: [], nextCursor: null, next: noComputer });
    expect((await read({}, caller)).next).toBe(withTasks);
    expect(canStartTask).toHaveBeenCalledTimes(2);
  });

  it("leaves search misses, Everything and nonempty lists independent of task availability", async () => {
    const { read, canStartTask } = fixture(false);
    const caller: ConnectionCaller = {
      ...connection,
      grant: { scope: "selected", tasks: true, resources: [] },
    };
    expect((await read({ query: "absent" }, caller)).next).toBe("No shared items matched.");
    expect((await read()).next).toContain("This Home has nothing set up yet.");
    expect(canStartTask).not.toHaveBeenCalled();
    const listed = fixture();
    expect((await listed.read({}, caller)).items).toHaveLength(1);
    expect(listed.canStartTask).not.toHaveBeenCalled();
  });

  it("describes an empty list for a shared computer with no apps", async () => {
    const { read, computerApps } = fixture();
    computerApps.mockResolvedValueOnce({
      computers: [{ computerId: macId, name: "Studio", apps: [] }],
      phones: [],
    });
    const result = await read(
      {},
      {
        ...connection,
        grant: {
          scope: "selected",
          tasks: false,
          resources: [{ kind: "device-apps", deviceId: macId }],
        },
      },
    );
    expect(computerApps).toHaveBeenCalledOnce();
    expect(result).toEqual({ items: [], nextCursor: null, next: nothingUsable });
  });

  it("describes an empty list for a shared plugin with only a page", async () => {
    const { read, plugin } = fixture();
    plugin.slug = null;
    plugin.hasPage = true;
    const result = await read(
      {},
      {
        ...connection,
        grant: {
          scope: "selected",
          tasks: false,
          resources: [
            {
              kind: "plugin",
              target: { kind: "installed", pluginId: plugin.id },
              access: "read",
            },
          ],
        },
      },
    );
    expect(result).toEqual({ items: [], nextCursor: null, next: nothingUsable });
  });

  it("counts neither files nor exceptions to wider grants as things listed here", async () => {
    const { read } = fixture(false);
    for (const tasks of [true, false]) {
      const caller: ConnectionCaller = {
        ...connection,
        grant: {
          scope: "selected",
          tasks,
          files: [macId],
          resources: [
            {
              kind: "plugin",
              target: { kind: "installed", pluginId: "calendar" },
              access: "read",
              tools: [],
            },
          ],
        },
      };
      expect(await read({}, caller)).toEqual({
        items: [],
        nextCursor: null,
        next: tasks ? tasksOnly : nothingListed,
      });
    }
  });

  it("uses the recorded tab handler for a profile", async () => {
    const id = browserId;
    const tabId = "tab_profile";
    const { read, tabList } = fixture();
    // Direct work belongs to no task: an older prompt's taskId is ignored, never passed on.
    const result = await read({ id, taskId: createId("thread") });
    expect(tabList).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ caller: connection, operationKey: "discover-call" }),
    );
    expect(tabList.mock.calls[0]![0].input).not.toHaveProperty("taskId");
    expect(result).not.toHaveProperty("taskId");
    expect(result).toMatchObject({
      status: "completed",
      operationId,
      items: [
        {
          id: tabId,
          untrusted: true,
          use: { tool: "browser_use", argument: "tabId", value: tabId },
        },
      ],
    });
    expect((await read({ id: tabId })).item).toMatchObject({ id: tabId, kind: "tab" });
  });

  it("follows Mac apps and windows without a receipt, and passes live phone inventory through", async () => {
    const { read, computerApps } = fixture();
    const { items } = await read();
    const app = items!.find(({ kind }) => kind === "app")!;
    const mac = await read({ id: app.id });
    expect(mac).toMatchObject({
      item: { id: app.id, untrusted: true },
      items: [{ id: "tab_window" }],
    });
    expect(mac).not.toHaveProperty("operationId");
    expect((await read({ id: macId })).items).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: app.id })]),
    );
    const phone = await read({ id: phoneId });
    expect(phone).toMatchObject({ item: { kind: "phone" }, operationId });
    expect(computerApps).toHaveBeenCalledWith(
      expect.objectContaining({
        operationKey: "discover-call",
        input: expect.objectContaining({ computerId: phoneId }),
      }),
    );
    const installed = await read({ id: phone.items![0]!.id });
    expect(installed.item).toMatchObject({
      name: "Phone Notes",
      appId: "installed-app",
      untrusted: true,
      use: { tool: "computer_use", argument: "computerId", value: phoneId },
    });
  });

  it("offers a plugin that asks first, and its tools, to plugin_call with the note that calling asks", async () => {
    const { read } = fixture(true, 1, undefined, false, true);
    const calendar = { name: "Calendar", reachable: true, blocked: pluginAsksFirst };
    expect((await read()).items).toContainEqual(expect.objectContaining(calendar));
    const detail = await read({ id: "tools.calendar" });
    expect(detail.item).toMatchObject(calendar);
    expect(detail.items).toMatchObject([
      {
        id: "tools.calendar.read",
        blocked: pluginAsksFirst,
        use: { tool: "plugin_call", value: "tools.calendar.read" },
      },
    ]);
  });

  it("routes tool signatures, documents and references by their returned IDs", async () => {
    const { read } = fixture();
    const result = await read({ id: "tools.calendar" });
    expect(result.item).toMatchObject({
      pluginId: "plg-test",
      accounts: [{ accountId: "acc_work", label: "Work", access: "read" }],
    });
    expect(JSON.stringify(await read())).not.toContain("acc_work");
    const [tool, doc] = result.items!;
    expect(tool).toMatchObject({
      id: "tools.calendar.read",
      input: "{limit:number}",
      untrusted: true,
    });
    expect((await read({ id: tool!.id })).item).toMatchObject({
      signature: "(args: {limit:number}) => Event[]",
    });
    const document = await read({ id: doc!.id });
    expect(document.item).toMatchObject({ text: "Instruction text", untrusted: true });
    expect((await read({ id: document.items![0]!.id })).item).toMatchObject({
      text: "Reference text",
    });
    expect(document).not.toHaveProperty("operationId");
  });

  it("keeps delegated work reachable as a task and sends query to the task lookup", async () => {
    const { read, taskList } = fixture();
    const result = await read({ id: taskId, query: "Delegated" });
    expect(result.item).toMatchObject({ id: taskId, name: "Latest task" });
    expect(result.items).toMatchObject([
      { id: childId, use: { tool: "opensteer_task_read", argument: "taskId", value: childId } },
    ]);
    expect(taskList).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        input: expect.objectContaining({ parentTaskId: taskId, query: "Delegated" }),
      }),
    );
  });

  it("pages filtered inventory and refuses a cursor with different filters", async () => {
    const profiles = Array.from({ length: 55 }, (_, i) => ({
      id: createId("browserProfile"),
      name: `Matching ${i}`,
      home: null,
    }));
    const handler = discoverHandler(
      {
        browser_profile_list: async () => ({
          profiles: [...profiles, { id: browserId, name: "Other", home: null }],
          sites: [],
        }),
      },
      {
        tabs: { project: async () => ({ tabs: [], layout: { revision: 0, items: [] } }) },
      },
    );
    const caller: ConnectionCaller = {
      ...connection,
      grant: {
        scope: "selected",
        tasks: false,
        resources: profiles.map(({ id }) => ({ kind: "browser-profile", profileId: id })),
      },
    };
    const read = (query: string, cursor?: string) =>
      handler({
        operationKey: "test-paging",
        caller,
        input: discover.input.parse({ query, cursor }),
      });
    const first = await read("matching");
    const second = await read("matching", first.nextCursor!);
    expect(first.items!.map(({ id }) => id)).toEqual(profiles.slice(0, 50).map(({ id }) => id));
    expect(second.items!.map(({ id }) => id)).toEqual(profiles.slice(50).map(({ id }) => id));
    expect(second.nextCursor).toBeNull();
    await expect(read("different", first.nextCursor!)).rejects.toMatchObject({
      code: "bad_request",
    });
  });

  it("keeps the recorded receipt if the target disappears at admission", async () => {
    const { read, tabList } = fixture();
    tabList.mockRejectedValueOnce(
      new AgentOperationFailure(
        new OpensteerError({ code: "not_found", message: "Internal target name" }),
        { operationId, status: "refused" },
      ),
    );
    await expect(read({ id: browserId })).rejects.toMatchObject({
      receipt: { operationId, status: "refused" },
    });
  });

  it("points a missing computer target at discover", async () => {
    const devices = new DeviceToolHandlers({ devices: {} as never, access: {} as never });
    await expect(
      devices.computer_use({
        caller: connection,
        input: { code: "print(1)" },
        operationKey: "missing-target",
      }),
    ).rejects.toMatchObject({
      message:
        "Name the app or phone screen shared with you: computerId, and app for a Mac app, from discover.",
    });
  });

  it("uses the grant returned by the call's one live check for every lookup", async () => {
    const { read } = fixture();
    const original = {
      ...connection,
      grant: {
        scope: "selected",
        tasks: false,
        resources: [{ kind: "browser-profile", profileId: browserId }],
      },
    } satisfies ConnectionCaller;
    const changed = {
      ...original,
      grantRevision: 2,
      grant: {
        ...original.grant,
        resources: [{ kind: "browser-profile", profileId: createId("browserProfile") }],
      },
    } satisfies ConnectionCaller;
    // The call began under the old grant; its one live check returns the new one, and every
    // lookup of the call filters by it.
    const live = vi.fn(async () => changed);
    await expect(read({ id: browserId }, original, live)).rejects.toMatchObject({
      code: "not_found",
    });
    expect(live).toHaveBeenCalledTimes(1);
    // The other way round: shared now, though not when the call began.
    const widened = vi.fn(async () => original);
    expect(await read({ id: browserId }, changed, widened)).toMatchObject({
      item: { id: browserId },
      items: [{ id: "tab_profile" }],
    });
    // A root listing makes several lookups, all from that one check.
    const once = vi.fn(async () => connection);
    await read({}, connection, once);
    expect(once).toHaveBeenCalledTimes(1);
  });

  it("checks the cursor only after resolving the visible id", async () => {
    const { read, tabList } = fixture(true, 51);
    const { nextCursor } = await read({ id: macId });
    expect(nextCursor).toEqual(expect.any(String));
    for (const id of ["", createId("browserProfile")]) {
      for (const cursor of [nextCursor!, "", "x".repeat(4097)]) {
        await expect(read({ id, cursor })).rejects.toMatchObject({
          code: "not_found",
          message: hiddenTargetMessage,
        });
      }
    }
    const hidden = {
      ...connection,
      grant: {
        scope: "selected",
        tasks: false,
        resources: [{ kind: "browser-profile", profileId: createId("browserProfile") }],
      },
    } satisfies ConnectionCaller;
    await expect(read({ id: browserId, cursor: nextCursor! }, hidden)).rejects.toMatchObject({
      code: "not_found",
    });
    await expect(read({ id: browserId, cursor: nextCursor! })).rejects.toMatchObject({
      code: "bad_request",
    });
    expect(tabList).not.toHaveBeenCalled();
  });

  it("returns one recorded read for a page filtered by profile", async () => {
    const { read, tabList } = fixture();
    const result = await read({ id: browserId });
    expect(result).toMatchObject({
      items: [{ id: "tab_profile", kind: "tab", groupId }],
      operationId,
      status: "completed",
    });
    expect(tabList).toHaveBeenCalledTimes(1);
    expect(tabList.mock.calls[0]?.[0].discoveryTab).toBeTypeOf("function");
  });

  it("pages beyond 50 windows before proceeding to apps", async () => {
    const { read } = fixture(true, 51);
    const first = await read({ id: macId });
    expect(first.items).toHaveLength(50);
    expect(first.items?.every((entry) => entry.kind === "tab")).toBe(true);
    const second = await read({ id: macId, cursor: first.nextCursor! });
    expect(second.items).toMatchObject([{ id: "tab_window_50" }, { kind: "app", name: "Notes" }]);
    expect(second.nextCursor).toBeNull();
  });

  it.each(["failed", "pending", "unknown"])(
    "preserves the recorded phone read outcome %s",
    async (status) => {
      const { read, computerApps } = fixture();
      const phone = await read({ id: phoneId });
      const original = computerApps.getMockImplementation()!;
      computerApps.mockImplementation((call) =>
        call.input.computerId === phoneId
          ? Promise.resolve({
              status,
              operationId,
              next: "Check this receipt.",
            })
          : original(call),
      );
      expect(await read({ id: phone.items![0]!.id })).toEqual({
        status,
        operationId,
        next: "Check this receipt.",
      });
    },
  );

  it("keeps a recorded read's receipt when a later step of the same call fails", async () => {
    const later = new OpensteerError({ code: "conflict", message: "Tabs are unavailable." });
    const { read, computerApps } = fixture(true, 1, async () => {
      throw later;
    });
    const original = computerApps.getMockImplementation()!;
    computerApps.mockImplementation((call) =>
      call.input.computerId === macId
        ? Promise.resolve({
            computer: {
              computerId: macId,
              name: "Studio",
              apps: [{ name: "Mail", bundleId: "com.apple.mail", access: "read" as const }],
            },
            nextCursor: null,
            status: "completed",
            operationId,
          })
        : original(call),
    );
    const id =
      "app:" + Buffer.from(JSON.stringify([macId, "com.apple.mail"])).toString("base64url");
    const failure = await read({ id }).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(AgentOperationFailure);
    expect(failure).toMatchObject({
      cause: later,
      receipt: { operationId },
    });
    // Nothing was recorded before a refusal of an unknown app: no receipt to keep.
    const missing =
      "app:" + Buffer.from(JSON.stringify([macId, "com.missing"])).toString("base64url");
    computerApps.mockImplementation(original);
    await expect(read({ id: missing })).rejects.not.toBeInstanceOf(AgentOperationFailure);
  });

  it("returns a completed receipt beside a missing phone app", async () => {
    const { read } = fixture();
    const id =
      "phone-app:" +
      Buffer.from(JSON.stringify([phoneId, "missing", "", "0"])).toString("base64url");
    expect(await read({ id })).toMatchObject({
      status: "completed",
      operationId,
      error: { code: "not_found", message: hiddenTargetMessage, next: null },
    });
  });

  it("returns a stored receipt without fabricating a listing or a missing item", async () => {
    const { read, tabList } = fixture();
    const original = await read({ id: "tab_profile" });
    expect(original.item).toMatchObject({ id: "tab_profile" });
    const stored = {
      status: "completed",
      operationId,
      summary: { tabs: 1 },
      replayed: true,
    };
    tabList.mockResolvedValueOnce(stored);
    expect(await read({ id: "tab_profile" })).toEqual({
      ...stored,
      next: expect.stringContaining("stored receipt"),
    });
  });

  it("offers usable hints for discovered resource IDs", async () => {
    const { read } = fixture();
    const root = await read();
    const outcomes = await Promise.all(root.items!.map(({ id }) => read({ id })));
    const pluginDetails = await read({ id: "tools.calendar" });
    const doc = pluginDetails.items!.find(({ kind }) => kind === "document")!;
    const document = await read({ id: doc.id });
    const items = [
      ...root.items!,
      ...outcomes.flatMap((result) => [
        ...(result.item ? [result.item] : []),
        ...(result.items ?? []),
      ]),
      ...document.items!,
      (await read({ id: macId })).item!,
    ];
    expect(new Set(items.map(({ kind }) => kind))).toEqual(
      new Set([
        "browser-profile",
        "tab",
        "app",
        "phone",
        "device",
        "plugin",
        "task",
        "tool",
        "document",
      ]),
    );
    const offered = toolsFor(connection);
    for (const { use } of items) {
      expect(offered.map(({ name }) => name)).toContain(use.tool);
      const tool =
        use.tool === "discover" ? discover : agentTools.find(({ name }) => name === use.tool)!;
      const arguments_ =
        use.tool === "browser_use"
          ? { code: "print(1)", [use.argument]: use.value }
          : use.tool === "computer_use"
            ? {
                code: "print(1)",
                computerId: use.computerId ?? use.value,
                [use.argument]: use.value,
              }
            : use.tool === "plugin_call"
              ? { calls: { path: use.value, input: {} } }
              : { [use.argument]: use.value };
      const advertised = connectionToolSchema(tool, connection.grant);
      const description = JSON.stringify(use);
      expect(tool.input.safeParse(arguments_).success, description).toBe(true);
      expect(Object.keys(advertised.properties ?? {}), description).toEqual(
        expect.arrayContaining(Object.keys(arguments_)),
      );
      expect(Object.keys(arguments_), description).toEqual(
        expect.arrayContaining(advertised.required ?? []),
      );
    }
  });

  it("serializes hidden, missing and malformed IDs identically for every route", async () => {
    const { read } = fixture();
    const { read: hidden } = fixture(false);
    const offered = await read();
    const macApp = offered.items!.find(({ kind }) => kind === "app")!;
    const phone = await read({ id: phoneId });
    const plugin = await read({ id: "tools.calendar" });
    const document = await read({ id: plugin.items![1]!.id });
    const refused = async (id: string) => {
      try {
        await hidden({ id });
        throw new Error("Expected discover to refuse");
      } catch (error) {
        return agentToolFailureResult(agentToolFailure(error, "read", undefined, true), {
          tools: new Set(["discover"]),
        });
      }
    };
    const missing = await refused(createId("browserProfile"));
    expect(missing).toMatchObject({
      isError: true,
      structuredContent: {
        error: { code: "not_found", message: hiddenTargetMessage, next: null },
      },
    });
    for (const id of [
      browserId,
      "tab_profile",
      macId,
      macApp.id,
      phoneId,
      phone.items![0]!.id,
      taskId,
      "tools.calendar",
      plugin.items![0]!.id,
      plugin.items![1]!.id,
      document.items![0]!.id,
      "no such browser",
      "",
      "app:!",
      "doc:!",
      "phone-app:!",
    ])
      expect(JSON.stringify(await refused(id)), id).toBe(JSON.stringify(missing));
  });
});
