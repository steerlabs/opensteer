import type { HostSnapshot } from "@opensteer/client/host";
import type { ScreenNavigation, ScreenView } from "@opensteer/client/screen";
import { isVoiceThread } from "@opensteer/client/voice";
import { AgentConnectionIdSchema, ThreadIdSchema } from "@opensteer/core";
import { workspaceItemLimit, WorkspaceReferenceIdSchema } from "@opensteer/protocol";
import { isRecord } from "@opensteer/shared/isRecord";
import { StackActions } from "@react-navigation/native";
import { paramsTabId } from "../browser/surface-route.js";
import {
  draftHasContent,
  newTaskDraftKey,
  type ThreadDraftStore,
} from "../client/thread-drafts.js";
import { newTaskDraftId } from "../home/home-draft.js";
import { openReferenceDestination } from "../markdown/open-reference.js";
import { browserOrigin } from "../navigation-places.js";
import { enterSide, navigationRef } from "../navigation-ref.js";
import { presentedFrom } from "../navigation-presentations.js";
import type { RootParamList } from "../navigation.js";
import { sidebarDockedRef, sidebarRef } from "../sidebar/sidebar-context.js";
import { homePlace, type StackView } from "../top-level.js";
import { show } from "./navigation.js";
import type { WorkspaceList } from "./workspace-items.js";
import type { WorkspaceSidebar } from "./workspace-sidebar.js";

type Route = StackView["routes"][number];
function params(route: Route | undefined) {
  return isRecord(route?.params) ? route.params : {};
}

// Only app navigation belongs here. Native taps, forms and product mutations stay with their owner.
const pages = {
  automations: "Schedules",
  agents: "Agents",
  apps: "Apps",
  search: "TaskSearch",
  done: "DoneTasks",
  account: "Deployment",
  settings: "Settings",
  "settings/general": "SettingsGeneral",
  "settings/account": "SettingsAccount",
  "settings/devices": "SettingsDevices",
  "settings/ai": "SettingsAI",
  "settings/ai-sharing": "SettingsAiSharing",
  "settings/messaging": "SettingsMessaging",
  "settings/external-agents": "SettingsExternalAgents",
  "settings/plugins": "SettingsPlugins",
  "settings/sign-ins": "SettingsSignIns",
} as const satisfies Record<string, keyof RootParamList>;

const taskPages = {
  "task-settings": "ThreadSettings",
  "task-automations": "Schedules",
  "task-activity": "ConversationActivity",
  "find-in-task": "ThreadFind",
} as const satisfies Record<string, keyof RootParamList>;

const surfaces: Partial<Record<keyof RootParamList, string>> = {
  Schedule: "automation",
  Schedules: "automations",
  WorkspaceBrowser: "tab",
  BrowserTabs: "tabs",
  ThreadTabs: "tabs",
  AgentView: "agent",
  Thread: "task",
  RequestSheet: "request",
  TaskSearch: "search",
  DoneTasks: "done",
  LayoutPage: "custom-page",
};

function surface(route: Route) {
  if (route.name === "Home") return homePlace(route) === "Tabs" ? "tabs" : "home";
  return (
    surfaces[route.name as keyof RootParamList] ??
    route.name.replace(/([a-z])([A-Z])/gu, "$1-$2").toLowerCase()
  );
}

export interface MobileWorkspace {
  readonly deploymentId: string;
  readonly userId: string;
  readonly voiceThreadId: string | null;
  readonly personalSettings: HostSnapshot["personalSettings"];
  readonly drafts: Pick<ThreadDraftStore, "readDraft">;
  readonly items: ReadonlyMap<string, WorkspaceList>;
  readonly sidebar: Omit<WorkspaceSidebar, "hostClient"> | null;
  readonly state: StackView;
  /** The keyboard is up, outside a call. */
  readonly typing: boolean;
}

function focusedId(route: Route): string | undefined {
  const data = params(route);
  // A link's message or request is an initial scroll instruction. It can outlive the
  // row or precede its load. The transcript reports visible rows independently.
  if (route.name === "Thread") return ThreadIdSchema.safeParse(data.threadId).data;
  if (route.name === "AgentView") return AgentConnectionIdSchema.safeParse(data.connectionId).data;
  const source = data.source;
  const candidate =
    data.requestId ??
    data.triggerId ??
    data.runId ??
    data.messageId ??
    data.connectionId ??
    data.machineId ??
    (isRecord(source) && source.kind === "attachment" ? source.attachmentId : null);
  return WorkspaceReferenceIdSchema.safeParse(candidate).data;
}

/** A tab can have the task's grid or All apps between it and the conversation. */
function browserTask(input: MobileWorkspace, key: string) {
  const { route, depth } = browserOrigin(input.state, key);
  const data = params(route);
  return route?.name === "Thread" && data.deploymentId === input.deploymentId
    ? { threadId: data.threadId, depth }
    : null;
}

/** Read the native stack, including Home's nested tab switcher and the screen beneath a sheet. */
export function workspaceView(input: MobileWorkspace | null): ScreenView {
  const unavailable = { threadId: null, tabId: null, foreground: false };
  if (!input) return unavailable;
  const { state, deploymentId, userId, voiceThreadId } = input;
  const root = state.routes[0];
  const top = state.routes[state.index];
  const modal = presentedFrom(state);
  const index = modal < 0 ? state.index : modal - 1;
  const base = state.routes[index];
  if (
    !top ||
    !base ||
    root?.name !== "Home" ||
    params(root).deploymentId !== deploymentId ||
    state.routes.slice(index, state.index + 1).some((route) => {
      const id = params(route).deploymentId;
      return id !== undefined && id !== deploymentId;
    })
  )
    return unavailable;

  const tabId = base.name === "WorkspaceBrowser" ? paramsTabId(base.params) : null;
  const under = tabId ? browserTask(input, base.key)?.threadId : null;
  const beside = tabId ? input.items.get(base.key)?.threadId : undefined;
  const threadId =
    ThreadIdSchema.safeParse(
      (modal >= 0 ? params(top).threadId : null) ?? beside ?? params(base).threadId ?? under,
    ).data ?? null;
  const history = threadId !== null && isVoiceThread(input, threadId);
  const screen = base.name === "Thread" && history ? "voice-history" : surface(base);
  const sidebar = modal < 0 ? input.sidebar : null;
  const drawer = sidebar?.docked === false;
  const focus = drawer ? undefined : focusedId(top);
  // A drawer covers the route. A docked list sits alongside it, behind any native sheet.
  // Keep Search and Done's own ordered tasks separate from Recent.
  const primary =
    drawer || (screen === "home" && modal < 0)
      ? []
      : (input.items.get(top.key)?.visibleIds() ?? []);
  const ordered =
    sidebar && (drawer || (screen !== "search" && screen !== "done"))
      ? [...primary, ...sidebar.visibleTasks()].slice(0, workspaceItemLimit)
      : primary;
  const draftKey =
    drawer || modal >= 0
      ? null
      : screen === "home"
        ? newTaskDraftKey(newTaskDraftId(params(root).manager === true))
        : screen === "task" || beside
          ? threadId
          : null;
  const draft = draftKey && input.drafts.readDraft(deploymentId, userId, draftKey);
  const actions: string[] = [];
  const shortcuts: string[] = [];
  if (modal < 0 && !drawer) {
    if (screen !== "home") actions.push("home");
    if (screen !== "tabs") actions.push("tabs");
    if (sidebarRef.current && !sidebarDockedRef.current && !sidebar) actions.push("sidebar");
    for (const [action, name] of Object.entries(pages)) {
      if (name === top.name && !(name === "Schedules" && threadId)) continue;
      // Leave room for the person's sidebar. Settings also exposes its own sections.
      if (action.startsWith("settings/") && !top.name.startsWith("Settings"))
        shortcuts.push(action);
      else actions.push(action);
    }
    if (voiceThreadId && (screen !== "voice-history" || threadId !== voiceThreadId))
      actions.push("voice-history");
    if (screen === "task" && threadId) actions.push(...Object.keys(taskPages));
  }
  // Leaving a sign-in or approval flow can have consequences. Only the person closes it.
  if (
    drawer ||
    (state.index > 0 &&
      (modal < 0 ||
        [
          "Agents",
          "BrowserTabs",
          "PlaceAgents",
          "ThreadFind",
          "ConversationActivity",
          "MessageHistory",
          "ReplyPlaces",
          "ThreadStep",
          "FileViewer",
          "RunningNow",
        ].includes(top.name)))
  )
    actions.push("back");
  const actionLabels: Record<string, string> = {};
  if (sidebar?.openPage) {
    for (const [handle, page] of sidebar.destinations) {
      if (actions.length >= workspaceItemLimit) break;
      actions.push(handle);
      actionLabels[handle] = page.title.trim().slice(0, 64);
    }
  }
  actions.push(...shortcuts.slice(0, workspaceItemLimit - actions.length));

  return {
    foreground: true,
    // A list or a sheet can be about a task without showing it.
    covered: beside || base.name === "Thread" ? undefined : "task",
    screen,
    threadId: history ? null : threadId,
    tabId,
    actions,
    viewKey: top.key,
    ...(Object.keys(actionLabels).length ? { actionLabels } : {}),
    ...(drawer ? { overlay: "sidebar" } : modal < 0 ? {} : { overlay: surface(top) }),
    ...(focus && !(history && focus === threadId) ? { focusedId: focus } : {}),
    ...(ordered?.length ? { visibleIds: ordered } : {}),
    ...(draftKey ? { draft: Boolean(draft && draftHasContent(draft)) } : {}),
  };
}

/** Recheck the current deployment, top screen and offered actions at dispatch. */
export function navigateWorkspace(
  input: MobileWorkspace | null,
  target: ScreenNavigation,
): boolean {
  if (!input || !navigationRef.isReady()) return false;
  const view = workspaceView(input);
  // Whatever opens here covers the message being typed. In a call the person says where to go.
  if (!view.foreground || (input.typing && view.draft)) return false;
  const { deploymentId, voiceThreadId } = input;
  if (target.kind === "action") {
    const { action } = target;
    if (!view.actions?.includes(action)) return false;
    if (action === "sidebar" || (action === "back" && view.overlay === "sidebar")) {
      if (!sidebarRef.current) return false;
      if (action === "sidebar") sidebarRef.current.open();
      else sidebarRef.current.close();
      return true;
    }
    if (action.startsWith("custom/")) {
      const page = input.sidebar?.destinations.get(action);
      if (!page || !input.sidebar?.openPage) return false;
      input.sidebar.openPage(page.pluginId, page.path, page.title);
      return true;
    }
    if (action === "back") {
      navigationRef.goBack();
      return true;
    }
    if (action === "home" || action === "tabs")
      return enterSide({ name: action === "home" ? "Home" : "Tabs", params: { deploymentId } });
    if (action === "voice-history")
      return (
        voiceThreadId !== null && show(deploymentId, { kind: "thread", threadId: voiceThreadId })
      );
    if (Object.hasOwn(taskPages, action))
      navigationRef.dispatch(
        StackActions.push(taskPages[action as keyof typeof taskPages], {
          deploymentId,
          threadId: view.threadId,
        }),
      );
    else if (action === "settings/ai-sharing")
      navigationRef.dispatch(StackActions.push("SettingsAiSharing"));
    else
      navigationRef.dispatch(
        StackActions.push(pages[action as keyof typeof pages], { deploymentId }),
      );
    return true;
  }
  // Native sheets own navigation while presented. Going back first restores the correct stack.
  if (view.overlay === "agents" && target.kind === "agent") {
    return enterSide({
      name: "AgentView",
      params: { deploymentId, connectionId: target.connectionId },
    });
  }
  if (view.overlay === "sidebar") {
    if (target.kind === "reference" && target.destination.kind === "task" && input.sidebar) {
      input.sidebar.openTask(target.destination.threadId);
      return true;
    }
    sidebarRef.current?.close();
    if (
      target.kind === "reference" &&
      target.destination.kind === "tab" &&
      view.tabId === target.destination.tabId
    )
      return true;
  } else if (view.overlay) return false;
  if (target.kind === "agent") {
    navigationRef.dispatch(
      StackActions.push("AgentView", { deploymentId, connectionId: target.connectionId }),
    );
    return true;
  }
  if (target.destination.kind === "tab")
    return show(deploymentId, { kind: "tab", tabId: target.destination.tabId });
  if (target.destination.kind === "task" && view.tabId && view.viewKey) {
    const origin = browserTask(input, view.viewKey);
    // The common link handler already returns to a task immediately underneath.
    if (origin && origin.depth > 1 && origin.threadId === target.destination.threadId) {
      navigationRef.dispatch(StackActions.pop(origin.depth));
      return true;
    }
  }
  return openReferenceDestination(navigationRef, deploymentId, view.threadId, target.destination);
}
