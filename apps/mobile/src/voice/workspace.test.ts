import { createId, TabIdSchema } from "@opensteer/core";
import { type PhoneNode, workspaceItemLimit, WorkspaceNameSchema } from "@opensteer/protocol";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { newTaskDraftKey } from "../client/thread-drafts.js";
import { homeDraftId } from "../home/home-draft.js";
import { sidebarDockedRef, sidebarRef } from "../sidebar/sidebar-context.js";
import { sidebarDestinations } from "./workspace-sidebar.js";
import type { WorkspaceList } from "./workspace-items.js";
import { navigateWorkspace, workspaceView, type MobileWorkspace } from "./workspace.js";

const navigation = vi.hoisted(() => ({
  isReady: vi.fn(() => true),
  getState: vi.fn(),
  getCurrentRoute: vi.fn(),
  dispatch: vi.fn(),
  navigate: vi.fn(),
  goBack: vi.fn(),
}));
const enterSide = vi.hoisted(() => vi.fn(() => true));
vi.mock("../navigation-ref.js", () => ({ navigationRef: navigation, enterSide }));
vi.mock("@react-navigation/native", () => ({
  StackActions: { push: (name: string, params: object) => ({ name, params }) },
}));

const deploymentId = "deployment";
const threadId = createId("thread");
const tabId = TabIdSchema.parse("tab_example");
const voiceThreadId = createId("thread");
const route = (name: string, params: object = {}) => ({
  key: name + "-key",
  name,
  params: { deploymentId, ...params },
});
const task = route("Thread", { threadId });
const readDraft = vi.fn<MobileWorkspace["drafts"]["readDraft"]>(() => null);
function workspace(...stack: ReturnType<typeof route>[]): MobileWorkspace {
  const routes = [route("Home"), ...stack];
  const state = { routes, index: routes.length - 1 };
  navigation.getState.mockReturnValue(state);
  navigation.getCurrentRoute.mockReturnValue(routes.at(-1));
  return {
    state,
    deploymentId,
    userId: "person",
    voiceThreadId,
    personalSettings: null,
    drafts: { readDraft },
    items: new Map(),
    sidebar: null,
    typing: false,
  };
}
function act(input: MobileWorkspace, action: string) {
  return navigateWorkspace(input, { kind: "action", action });
}
beforeEach(() => {
  vi.clearAllMocks();
  sidebarRef.current = null;
  sidebarDockedRef.current = false;
});

describe("the phone workspace", () => {
  it("binds the current person and task draft without revealing its contents", () => {
    const unsent = { text: "unsubmitted text", userId: "person", updatedAt: "now" };
    readDraft.mockReturnValueOnce(unsent).mockReturnValueOnce(unsent);
    const start = workspaceView(workspace());
    expect(start).toMatchObject({ screen: "home", draft: true, tabId: null, threadId: null });
    expect(readDraft).toHaveBeenCalledWith(deploymentId, "person", newTaskDraftKey(homeDraftId));
    const work = workspaceView(workspace(task));
    expect(work).toMatchObject({ screen: "task", draft: true, threadId, focusedId: threadId });
    expect(readDraft).toHaveBeenLastCalledWith(deploymentId, "person", threadId);
    expect(JSON.stringify([start, work])).not.toContain(unsent.text);
    expect(start.actions).not.toContain("task-settings");
    expect(work.actions).toContain("task-settings");
    expect(work.actions?.every((name) => WorkspaceNameSchema.safeParse(name).success)).toBe(true);
  });

  it("answers for the manager's draft while Home sets one up, not the new task's", () => {
    const input = workspace();
    const setup = { ...input, state: { index: 0, routes: [route("Home", { manager: true })] } };
    readDraft.mockImplementation((_deployment, userId, key) =>
      key === newTaskDraftKey(homeDraftId) ? { text: "Half a task", userId, updatedAt: "" } : null,
    );
    expect(workspaceView(setup)).toMatchObject({ screen: "home", draft: false });
    expect(workspaceView(input)).toMatchObject({ screen: "home", draft: true });
    readDraft.mockImplementation(() => null);
  });

  it("treats the task's grid as Tabs and leaves the underlying draft alone", () => {
    const grid = route("ThreadTabs", { originThreadId: threadId });
    const view = workspaceView(workspace(task, grid));
    expect(view).toMatchObject({ screen: "tabs", threadId: null, tabId: null });
    expect(view.actions).toContain("back");
    expect(view.actions).not.toContain("task-settings");
    expect(readDraft).not.toHaveBeenCalled();
  });

  it("tracks the underlying task through tab replacements and the sheet in front", () => {
    const tab = route("WorkspaceBrowser", { tabId });
    const page = workspace(task, tab);
    const view = workspaceView(page);
    expect(view).toMatchObject({ screen: "tab", threadId, tabId });
    expect(view).not.toHaveProperty("focusedId");
    expect(
      navigateWorkspace(page, {
        kind: "reference",
        destination: { kind: "tab", tabId: TabIdSchema.parse("tab_other") },
      }),
    ).toBe(true);
    expect(navigation.dispatch).toHaveBeenCalledWith({
      name: "WorkspaceBrowser",
      params: { deploymentId, tabId: "tab_other" },
    });
    const requestId = createId("request");
    const request = workspace(task, tab, route("RequestSheet", { requestId }));
    expect(workspaceView(request)).toMatchObject({
      screen: "tab",
      overlay: "request",
      focusedId: requestId,
      threadId,
      tabId,
      actions: [],
    });
    expect(act(request, "home")).toBe(false);
    expect(act(request, "back")).toBe(false);
    expect(
      navigateWorkspace(request, { kind: "agent", connectionId: createId("agentConnection") }),
    ).toBe(false);
    expect(readDraft).not.toHaveBeenCalled();
    expect(navigation.dispatch).toHaveBeenCalledTimes(1);
  });

  it("keeps order and isolates the rendered list from underlying routes and nested Home", () => {
    const input = workspace();
    const home = input.state.routes[0]!;
    const items = new Map<string, WorkspaceList>([
      [home.key, { visibleIds: () => [tabId] }],
      [task.key, { visibleIds: () => [threadId] }],
    ]);
    const tabs = { ...home, state: { index: 1, routes: [{ name: "NewTask" }, { name: "Tabs" }] } };
    expect(workspaceView({ ...input, items }).visibleIds).toBeUndefined();
    expect(workspaceView({ ...input, items, state: { routes: [tabs], index: 0 } })).toMatchObject({
      screen: "tabs",
      visibleIds: [tabId],
    });
    const list = route("Schedules");
    const ordered = [createId("trigger"), createId("trigger")];
    items.set(list.key, { visibleIds: () => ordered });
    expect(workspaceView({ ...workspace(task, list), items })).toMatchObject({
      screen: "automations",
      visibleIds: ordered,
    });
    expect(
      workspaceView({ ...workspace(task, list, route("Agents")), items }).visibleIds,
    ).toBeUndefined();
  });

  it("tracks the paired task while it is visible, restoring the underlying one when it hides", () => {
    const tab = route("WorkspaceBrowser", { tabId, threadId });
    const input = workspace(task, tab);
    const beside = createId("thread");
    const ids = [createId("message"), createId("run")];
    const shown = workspaceView({
      ...input,
      items: new Map([[tab.key, { visibleIds: () => ids, threadId: beside }]]),
    });
    expect(shown).toMatchObject({ tabId, threadId: beside, visibleIds: ids });
    expect(readDraft).toHaveBeenLastCalledWith(deploymentId, "person", beside);
    expect(workspaceView(input)).toMatchObject({ tabId, threadId });
    expect(workspaceView(input).visibleIds).toBeUndefined();
  });

  it("does not treat an initial scroll target as a visible message or an open request", () => {
    const messageId = createId("message");
    const requestId = createId("request");
    const connectionId = createId("agentConnection");
    const linked = route("Thread", { threadId, messageId });
    const input = workspace(linked);
    expect(workspaceView(input).focusedId).toBe(threadId);
    const rows = new Map([[linked.key, { visibleIds: () => [messageId] }]]);
    expect(workspaceView({ ...input, items: rows })).toMatchObject({
      focusedId: threadId,
      visibleIds: [messageId],
    });
    rows.clear();
    expect(workspaceView({ ...input, items: rows }).visibleIds).toBeUndefined();
    expect(workspaceView(workspace(route("Thread", { threadId, requestId }))).focusedId).toBe(
      threadId,
    );
    expect(
      workspaceView(workspace(route("AgentView", { connectionId, requestId }))).focusedId,
    ).toBe(connectionId);
    expect(workspaceView(workspace(route("RequestSheet", { requestId }))).focusedId).toBe(
      requestId,
    );
  });

  it("offers Voice history separately and never treats it as the active task", () => {
    const home = workspace();
    expect(workspaceView({ ...home, voiceThreadId: null }).actions).not.toContain("voice-history");
    expect(act(home, "voice-history")).toBe(true);
    expect(navigation.dispatch).toHaveBeenCalledWith({
      name: "Thread",
      params: { deploymentId, threadId: voiceThreadId },
    });
    const history = workspaceView(workspace(route("Thread", { threadId: voiceThreadId })));
    expect(history.screen).toBe("voice-history");
    expect(history.actions).not.toContain("voice-history");
    expect(history.actions).not.toContain("task-settings");
    expect(history.draft).toBeUndefined();
    const previous = {
      ...workspace(task),
      personalSettings: {
        ownerId: createId("user"),
        agentHome: { computerId: createId("runner"), path: "/home" },
        voiceThreadId,
        voiceHistories: [{ id: threadId, createdAt: "2026-01-01T00:00:00Z", removed: true }],
      },
    };
    const earlier = workspaceView(previous);
    expect(earlier).toMatchObject({ screen: "voice-history", threadId: null });
    expect(earlier.focusedId).toBeUndefined();
    expect(earlier.actions).not.toContain("task-settings");
    expect(earlier.actions).toContain("voice-history");
    expect(earlier.draft).toBeUndefined();
    expect(act(previous, "voice-history")).toBe(true);
    expect(navigation.dispatch).toHaveBeenLastCalledWith({
      name: "Thread",
      params: { deploymentId, threadId: voiceThreadId },
    });
  });

  it("dispatches only offered local actions with app-owned params", () => {
    const input = workspace(task);
    expect(act(input, "settings/devices")).toBe(true);
    expect(navigation.dispatch).toHaveBeenLastCalledWith({
      name: "SettingsDevices",
      params: { deploymentId },
    });
    expect(act(input, "task-activity")).toBe(true);
    expect(navigation.dispatch).toHaveBeenLastCalledWith({
      name: "ConversationActivity",
      params: { deploymentId, threadId },
    });
    expect(act(input, "tabs")).toBe(true);
    expect(enterSide).toHaveBeenLastCalledWith({ name: "Tabs", params: { deploymentId } });
    expect(act(input, "back")).toBe(true);
    expect(navigation.goBack).toHaveBeenCalledOnce();
    for (const name of [
      "constructor",
      "__proto__",
      "https://example.com",
      "approve",
      "custom/page-0",
      "settings/unknown",
      "task-settings",
    ]) {
      expect(act(workspace(), name)).toBe(false);
    }
    expect(navigation.dispatch).toHaveBeenCalledTimes(2);
  });

  it("ignores stale routes, other deployments, protected sheets and an unmounted stack", () => {
    for (const input of [
      null,
      { ...workspace(), deploymentId: "other" },
      workspace(route("Thread", { threadId, deploymentId: "other" })),
      workspace(route("Thread", { threadId, deploymentId: "other" }), route("Agents")),
      { ...workspace(), state: { routes: [route("Deployments")], index: 0 } },
    ]) {
      expect(workspaceView(input)).toEqual({ foreground: false, threadId: null, tabId: null });
      expect(navigateWorkspace(input, { kind: "action", action: "settings" })).toBe(false);
    }
    navigation.isReady.mockReturnValueOnce(false);
    expect(act(workspace(), "settings")).toBe(false);
    expect(act(workspace(route("PluginConnect")), "back")).toBe(false);
    expect(navigation.dispatch).not.toHaveBeenCalled();
    expect(navigation.goBack).not.toHaveBeenCalled();
  });

  it("takes no one from a message they are typing, and holds back for nothing else", () => {
    const show = { kind: "reference", destination: { kind: "tab", tabId } } as const;
    const typing = { ...workspace(task), typing: true };
    readDraft.mockReturnValue({ text: "half a thought" } as never);
    expect(navigateWorkspace(typing, show)).toBe(false);
    expect(act(typing, "settings")).toBe(false);
    expect(navigation.dispatch).not.toHaveBeenCalled();
    // A message left with the keyboard put away is a draft like any other.
    expect(navigateWorkspace({ ...typing, typing: false }, show)).toBe(true);
    // The keyboard is up over an empty composer.
    readDraft.mockReturnValue(null);
    expect(navigateWorkspace({ ...workspace(task), typing: true }, show)).toBe(true);
    expect(navigation.dispatch).toHaveBeenCalledTimes(2);
  });

  it("opens product references through the same destinations as a link", () => {
    const target = workspace();
    const triggerId = createId("trigger");
    const requestId = createId("request");
    const runId = createId("run");
    const anchorMessageId = createId("message");
    expect(
      navigateWorkspace(target, {
        kind: "reference",
        destination: { kind: "automation", triggerId },
      }),
    ).toBe(true);
    expect(navigation.dispatch).toHaveBeenCalledWith({
      name: "Schedule",
      params: { deploymentId, triggerId },
    });
    expect(workspaceView(workspace(route("Schedule", { triggerId })))).toMatchObject({
      screen: "automation",
      focusedId: triggerId,
    });
    expect(
      navigateWorkspace(target, {
        kind: "reference",
        destination: { kind: "request", requestId, threadId, status: "pending" },
      }),
    ).toBe(true);
    expect(navigation.navigate).toHaveBeenCalledWith("RequestSheet", {
      deploymentId,
      threadId,
      requestId,
      opened: "reference",
    });
    expect(
      navigateWorkspace(target, {
        kind: "reference",
        destination: { kind: "run", threadId, runId, anchorMessageId },
      }),
    ).toBe(true);
    expect(navigation.navigate).toHaveBeenCalledWith("ConversationActivity", {
      deploymentId,
      threadId,
      runId,
      anchorMessageId,
    });
    expect(
      workspaceView(workspace(task, route("ConversationActivity", { runId, anchorMessageId }))),
    ).toMatchObject({ screen: "task", overlay: "conversation-activity", focusedId: runId });
    const under = workspace(task, route("WorkspaceBrowser", { tabId }));
    expect(
      navigateWorkspace(under, { kind: "reference", destination: { kind: "task", threadId } }),
    ).toBe(true);
    expect(navigation.goBack).toHaveBeenCalledOnce();
  });

  it("opens a resolved agent with the active deployment, replacing the roster sheet", () => {
    const connectionId = createId("agentConnection");
    const agent = { kind: "agent" as const, connectionId };
    const destination = { name: "AgentView", params: { deploymentId, connectionId } };
    expect(navigateWorkspace(workspace(task), agent)).toBe(true);
    expect(navigation.dispatch).toHaveBeenCalledWith(destination);
    expect(navigateWorkspace(workspace(task, route("Agents")), agent)).toBe(true);
    expect(enterSide).toHaveBeenCalledWith(destination);
    expect(workspaceView(workspace(route("AgentView", { connectionId })))).toMatchObject({
      screen: "agent",
      focusedId: connectionId,
    });
  });
});

describe("custom phone navigation", () => {
  const tasks = { visibleTasks: () => [], openTask: vi.fn() };
  const scope = { pluginId: "sidebar-plugin", screens: "home-screens" };
  const tree: PhoneNode[] = [
    {
      type: "Section",
      title: "Private section",
      action: { label: "Reports", icon: "plus", onPress: { screen: "/private-route" } },
      children: [
        {
          type: "Row",
          title: "Inbox",
          subtitle: "Private subtitle",
          onPress: { page: { path: "/private/inbox" } },
        },
        {
          type: "Pressable",
          onPress: { screen: "/today" },
          children: [{ type: "Text", children: "Today" }],
        },
        {
          type: "Pressable",
          accessibilityLabel: "Summary",
          onPress: { screen: "/summary" },
          children: [],
        },
      ],
    },
    { type: "Row", title: "Outside", onPress: { url: "https://example.com" } },
    { type: "Row", title: "Hidden", menu: [{ title: "Menu", onPress: { screen: "/hidden" } }] },
    { type: "Row", title: "Run", onPress: { tool: "change" } },
    { type: "Row", title: "Form", onPress: { tool: "form", form: { title: "Edit", fields: [] } } },
    { type: "Row", title: "Task", onPress: { task: threadId } },
    { type: "Row", title: "Inactive" },
  ];

  it("offers only current native page destinations, with bounded labels and no path or plugin ID", () => {
    const openPage = vi.fn();
    const sidebar = {
      ...tasks,
      openPage,
      docked: false,
      destinations: sidebarDestinations(tree, scope),
    };
    const drawer = { ...workspace(task), sidebar };
    const view = workspaceView(drawer);
    expect(view).toMatchObject({ screen: "task", overlay: "sidebar", threadId });
    expect(view.focusedId).toBeUndefined();
    expect(Object.values(view.actionLabels!)).toEqual(["Reports", "Inbox", "Today", "Summary"]);
    expect(view.actions).toEqual(["back", ...sidebar.destinations.keys()]);
    expect(JSON.stringify(view)).not.toMatch(
      /private|sidebar-plugin|home-screens|hidden|https:|\/inbox/iu,
    );
    const handles = Object.keys(view.actionLabels!);
    expect(
      handles.every(
        (name) => name.startsWith("custom/") && WorkspaceNameSchema.safeParse(name).success,
      ),
    ).toBe(true);
    expect(act(drawer, handles[0]!)).toBe(true);
    expect(openPage).toHaveBeenLastCalledWith(scope.screens, "/private-route", "Reports");
    expect(act(drawer, handles[1]!)).toBe(true);
    expect(openPage).toHaveBeenLastCalledWith(scope.pluginId, "/private/inbox", "Inbox");
    const updated = {
      ...drawer,
      sidebar: {
        ...sidebar,
        destinations: sidebarDestinations(
          [{ type: "Row", title: "Inbox", onPress: { screen: "/new" } }],
          scope,
        ),
      },
    };
    expect(act(updated, handles[1]!)).toBe(false);
    expect(act(workspace(task), handles[1]!)).toBe(false);
    expect(act(drawer, "custom/inbox")).toBe(false);
    expect(openPage).toHaveBeenCalledTimes(2);
    expect(navigation.dispatch).not.toHaveBeenCalled();
  });

  it("respects absent screens, modal ownership and the common action limit on a docked sidebar", () => {
    const pages = sidebarDestinations(tree, { ...scope, screens: null });
    expect([...pages.values()]).toEqual([
      { title: "Inbox", pluginId: scope.pluginId, path: "/private/inbox" },
    ]);
    const rows = Array.from({ length: 128 }, (_, index): PhoneNode => ({
      type: "Row",
      title: "z".repeat(100),
      onPress: { screen: "/page" + index },
    }));
    const sidebar = {
      ...tasks,
      docked: true,
      destinations: sidebarDestinations(rows, scope),
      openPage: vi.fn(),
    };
    const docked = { ...workspace(task), sidebar };
    const view = workspaceView(docked);
    expect(view.actions).toHaveLength(workspaceItemLimit);
    expect(view.actions).toContain("task-settings");
    expect(view.actions).toContain("settings");
    expect(view.actions).not.toContain("settings/general");
    const labels = Object.entries(view.actionLabels!);
    expect(labels.length).toBeGreaterThanOrEqual(12);
    for (const [name, label] of labels) {
      expect(view.actions).toContain(name);
      expect(label).toHaveLength(64);
    }
    const settings = workspaceView({ ...workspace(route("Settings")), sidebar });
    expect(settings.actions).toContain("settings/general");
    expect(settings.actions).toContain("settings/devices");
    const modal = { ...workspace(task, route("RequestSheet")), sidebar };
    expect(act(modal, labels[0]![0])).toBe(false);
    expect(sidebar.openPage).not.toHaveBeenCalled();
  });

  it("opens and closes just the drawer without navigating away from the task", () => {
    const control = { open: vi.fn(), close: vi.fn() };
    sidebarRef.current = control;
    const input = workspace(task);
    expect(act(input, "sidebar")).toBe(true);
    expect(control.open).toHaveBeenCalledOnce();
    expect(
      act(
        {
          ...input,
          sidebar: { ...tasks, docked: false, destinations: new Map(), openPage: undefined },
        },
        "back",
      ),
    ).toBe(true);
    expect(control.close).toHaveBeenCalledOnce();
    expect(navigation.goBack).not.toHaveBeenCalled();
    sidebarDockedRef.current = true;
    expect(act(input, "sidebar")).toBe(false);
  });

  it("reads the open drawer instead of the covered list and opens its task as a sidebar selection", () => {
    const order = [createId("thread"), threadId];
    const visibleTasks = vi.fn(() => order);
    const sidebar = {
      ...tasks,
      visibleTasks,
      docked: false,
      destinations: new Map(),
      openPage: undefined,
    };
    const transcript = [createId("message")];
    const items = new Map<string, WorkspaceList>([[task.key, { visibleIds: () => transcript }]]);
    const input = { ...workspace(task), items, sidebar };
    expect(workspaceView(input).visibleIds).toEqual(order);
    expect(
      navigateWorkspace(input, { kind: "reference", destination: { kind: "task", threadId } }),
    ).toBe(true);
    expect(tasks.openTask).toHaveBeenCalledExactlyOnceWith(threadId);
    expect(navigation.dispatch).not.toHaveBeenCalled();
    const column = { ...sidebar, docked: true };
    expect(workspaceView({ ...input, sidebar: column }).visibleIds).toEqual([
      ...transcript,
      ...order,
    ]);
    const search = route("TaskSearch");
    const results = [createId("thread")];
    items.set(search.key, { visibleIds: () => results });
    visibleTasks.mockClear();
    expect(workspaceView({ ...workspace(search), sidebar: column, items }).visibleIds).toEqual(
      results,
    );
    expect(
      workspaceView({ ...workspace(task, route("RequestSheet")), sidebar, items }).visibleIds,
    ).toBeUndefined();
    expect(visibleTasks).not.toHaveBeenCalled();
  });
});
