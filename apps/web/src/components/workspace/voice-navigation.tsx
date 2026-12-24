import {
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { useLocation, useNavigate, type Location } from "react-router";
import { AgentConnectionIdSchema, RequestIdSchema, RunnerIdSchema } from "@opensteer/core";
import { handlePersonShow, personShowFromCall, type HostClient } from "@opensteer/client/host";
import { VoiceContext, useVoiceOn } from "@opensteer/client/react";
import type { FileOpenInput } from "@opensteer/client/references";
import {
  isVoiceThread,
  type VoiceController,
  type WorkspaceNavigation,
  type WorkspaceView,
} from "@opensteer/client/voice";
import {
  WorkspaceNameSchema,
  workspaceItemLimit,
  type PersonShowMessage,
} from "@opensteer/protocol";
import {
  composerDraftKeyFor,
  composerDrafts,
  holdsContent,
  homeDraftId,
} from "../composer-drafts.js";
import { useDictation } from "../dictation.js";
import { FileViewer } from "../references/file-viewer.js";
import { useOpenPersonalDestination } from "../references/reference-scope.js";
import { settingsSections } from "../settings/copy.js";
import { useVoiceRuntime } from "../voice.js";
import { useVoiceCursor } from "../voice-cursor.js";
import { agentViewPath, isSetupPath, SettingsAddressContext, workOwnerAt } from "./navigation.js";
import { taskViews } from "./task-views.js";
import { useWorkspace } from "./workspace-context.js";
import { PageViewContext, type PageView } from "./workspace-view.js";

const settingsPages = [
  ...settingsSections,
  "sign-ins/chrome",
  "sign-ins/browsers",
  "sign-ins/passwords",
].map((page) => "settings/" + page);

function settingsView(pathname: string) {
  const address = pathname.slice(1);
  const screen =
    settingsPages.findLast((page) => address === page || address.startsWith(page + "/")) ??
    "settings";
  const id = address.split("/")[2];
  const focusedId =
    screen === "settings/devices"
      ? RunnerIdSchema.safeParse(id).data
      : screen === "settings/external-agents"
        ? AgentConnectionIdSchema.safeParse(id).data
        : undefined;
  return { screen, overlay: "settings", ...(focusedId ? { focusedId } : {}) };
}

/** Read the identifiers on the rendered rows, in their actual order. No labels, draft text or URLs. */
const rowSelectors = new Map([
  ["sidebar", "#app-sidebar [data-voice-row]"],
  ["automations", "[data-automation-id]"],
  ["settings/external-agents", ".settings-layout [data-connection-id]"],
  ["settings/devices", ".settings-layout [data-device-id]"],
  ["task", ".thread [data-run-id], .thread [data-message-id]"],
  ["voice-history", ".thread [data-run-id], .thread [data-message-id]"],
]);

function visibleIds(...surfaces: string[]): string[] {
  const ids = new Set<string>();
  for (const surface of surfaces) {
    const selector = rowSelectors.get(surface);
    if (!selector) continue;
    const rows = [];
    for (const row of document.querySelectorAll<HTMLElement>(selector)) {
      if (row.closest('[inert],[aria-hidden="true"]')) continue;
      const rect = row.getBoundingClientRect();
      if (!rect.width || !rect.height || rect.bottom <= 0 || rect.top >= window.innerHeight)
        continue;
      const x = rect.left + rect.width / 2;
      const y = (Math.max(0, rect.top) + Math.min(window.innerHeight, rect.bottom)) / 2;
      if (!row.contains(document.elementFromPoint(x, y))) continue;
      const id =
        row.dataset.automationId ??
        row.dataset.connectionId ??
        row.dataset.messageId ??
        row.dataset.runId ??
        row.dataset.deviceId ??
        row.dataset.voiceRow?.replace(/^tab:/u, "");
      if (id) rows.push({ id, top: rect.top, left: rect.left });
    }
    // A customized layout can reorder rows without changing the DOM order.
    rows.sort((a, b) => a.top - b.top || a.left - b.left);
    for (const row of rows) {
      ids.add(row.id);
      if (ids.size === workspaceItemLimit) return [...ids];
    }
  }
  return [...ids];
}

function activeRequest() {
  // A list containing a question is not the question's detail view, and one on an automation's
  // page is part of that page.
  const card = document.activeElement?.closest<HTMLElement>("[data-request-id]");
  const focused =
    document.querySelector<HTMLElement>("[data-focused-request-id]")?.dataset.focusedRequestId ??
    (card?.closest("[data-page-asks]") ? undefined : card?.dataset.requestId);
  return focused ? RequestIdSchema.safeParse(focused).data : undefined;
}

function composer() {
  return document.querySelector<HTMLElement>(
    '.app-shell__main [data-composer-input]:not([aria-disabled="true"], [contenteditable="false"], :disabled, [inert] *)',
  );
}

function canGoBack() {
  const state: unknown = window.history.state;
  return typeof state === "object" && state && "idx" in state && Number(state.idx) > 0;
}

/** Local observations cost nothing while the microphone is off. The controller coalesces changes. */
function ObserveWorkspace({
  voice,
  locationKey,
}: {
  voice: VoiceController | null;
  locationKey: string;
}) {
  const live = useVoiceOn();
  const { sidebar } = useWorkspace();
  useEffect(() => {
    if (!live || !voice) return;
    const refresh = () => voice.refreshContext();
    // A page can take the focus as it appears, before the shell commits the new route.
    const refocus = () => queueMicrotask(refresh);
    document.addEventListener("visibilitychange", refresh);
    document.addEventListener("focusin", refocus);
    document.addEventListener("focusout", refocus);
    document.addEventListener("scrollend", refresh, true);
    window.addEventListener("resize", refresh);
    const unsubscribe = composerDrafts.subscribeContent(refresh);
    const unsubscribeSidebar = sidebar.subscribe(refocus);
    // Skip text streaming and controls like the voice meter. Only changed destinations,
    // overlays or fields can affect the current projection.
    const marker = [
      "[data-voice-row]",
      "[data-automation-id]",
      "[data-connection-id]",
      "[data-device-id]",
      "[aria-modal=true]",
      "[data-composer-input]",
      "[data-focused-request-id]",
      "[data-message-id]",
      "[data-run-id]",
    ].join(",");
    const relevant = (node: Node) =>
      node instanceof HTMLElement && (node.matches(marker) || !!node.querySelector(marker));
    const observer = new MutationObserver((changes) => {
      if (changes.some((change) => [...change.addedNodes, ...change.removedNodes].some(relevant)))
        refresh();
    });
    observer.observe(document.body, { childList: true });
    for (const list of document.querySelectorAll(
      ".workspace__conversation, #app-sidebar, .settings-layout__main",
    )) {
      observer.observe(list, { childList: true, subtree: true });
    }
    return () => {
      unsubscribe();
      unsubscribeSidebar();
      observer.disconnect();
      document.removeEventListener("visibilitychange", refresh);
      document.removeEventListener("focusin", refocus);
      document.removeEventListener("focusout", refocus);
      document.removeEventListener("scrollend", refresh, true);
      window.removeEventListener("resize", refresh);
    };
  }, [voice, live, locationKey, sidebar]);
  return null;
}

/**
 * A call belongs to the window. Its view and actions share the workspace's own navigation
 * and reference destinations. Only safe local choices are offered here. Writes and approvals
 * stay with the regular product commands and the person.
 */
export function WorkspaceVoice({
  hostClient,
  children,
}: {
  readonly hostClient: HostClient;
  readonly children: ReactNode;
}) {
  const location = useLocation();
  const navigate = useNavigate();
  const settings = useContext(SettingsAddressContext);
  const { nav, dock, work, selection, phone, sidebar } = useWorkspace();
  const cursor = useVoiceCursor();
  const { controller: dictation } = useDictation();
  const [file, setFile] = useState<FileOpenInput | null>(null);
  const openReference = useOpenPersonalDestination(setFile);
  const page = useRef<PageView | null>(null);
  const deployment = hostClient.getSnapshot().deploymentId;
  const foreground = () =>
    document.visibilityState === "visible" &&
    !!deployment &&
    hostClient.getSnapshot().deploymentId === deployment;
  const blocked = () =>
    isSetupPath(location.pathname) ||
    !!document.querySelector('[aria-modal="true"]:not([aria-labelledby="settings-title"])');

  function placeInFront() {
    return (
      work &&
      (!dock.open ||
        !!document.activeElement?.closest(".workspace__middle") ||
        !!document.querySelector(".thread--sheet-closed"))
    );
  }

  function localActions() {
    const actions = new Map<string, () => void>();
    if (!foreground()) return actions;
    if (file) {
      actions.set("back", () => setFile(null));
      return actions;
    }
    if (blocked()) return actions;
    const side = sidebar.current;
    if (!settings && side) {
      if (side.presentation === "hidden") actions.set("sidebar", sidebar.toggle);
      else if (side.view === "search") {
        actions.set("back", side.closeSearch);
        return actions;
      } else {
        if (side.presentation === "drawer") actions.set("back", side.closeDrawer);
        else actions.set("hide-sidebar", sidebar.toggle);
        for (const { value: view } of taskViews) {
          if (view !== side.view) actions.set("tasks-" + view, () => side.select(view));
        }
      }
      actions.set("search", side.openSearch);
      if (side.presentation === "drawer") return actions;
    }
    if (canGoBack()) actions.set("back", () => void navigate(-1));
    if (settings) actions.set("close-settings", nav.leaveSettings);
    const show = (open: () => void) => () => {
      dock.show();
      open();
    };
    actions.set(
      "home",
      show(() => nav.openConversation("/")),
    );
    actions.set(
      "voice-history",
      show(() => nav.openConversation("/voice")),
    );
    actions.set(
      "automations",
      show(() => nav.openPage("/automations")),
    );
    actions.set(
      "apps",
      show(() => nav.openPage("/apps")),
    );
    actions.set("settings", () => void navigate("/settings/general"));
    actions.set("new-tab", () => nav.showLauncher());
    if (!settings) {
      if (work && !phone) {
        if (dock.open) actions.set("hide-conversation", dock.close);
        else actions.set("show-conversation", dock.show);
      }
      if (work) actions.set("hide-tab", nav.hideComputer);
      const field = composer();
      if (field && field !== document.activeElement)
        actions.set("focus-composer", () => field.focus());
      if (!placeInFront() && !activeRequest()) {
        for (const [name, action] of Object.entries(page.current?.actions ?? {})) {
          if (actions.size >= workspaceItemLimit) break;
          if (name.startsWith("custom/") && WorkspaceNameSchema.safeParse(name).success)
            actions.set(name, action.open);
        }
      }
    }
    // A custom page's actions take precedence over shortcuts also available inside Settings.
    for (const page of settingsPages) {
      if (actions.size >= workspaceItemLimit) break;
      actions.set(page, () => void navigate("/" + page));
    }
    return actions;
  }

  function currentView(): WorkspaceView {
    if (!foreground()) return { foreground: false, threadId: null, tabId: null };
    const snapshot = hostClient.getSnapshot();
    const owner = workOwnerAt(location.pathname);
    const threadId =
      owner?.kind === "task" && !isVoiceThread(snapshot, owner.threadId) ? owner.threadId : null;
    const tabId =
      selection.kind === "place" && snapshot.tabs.get(selection.destination.tabId)
        ? selection.destination.tabId
        : null;
    const actions = [...localActions().keys()];
    const base = {
      threadId,
      tabId,
      foreground: true,
      actions,
      viewKey: settings?.key ?? location.key,
    };
    if (file?.source.kind === "attachment")
      return {
        ...base,
        screen: "attachment",
        overlay: "file",
        focusedId: file.source.attachmentId,
      };
    const side = !settings && !blocked() && sidebar.current;
    if (
      side &&
      (side.presentation === "drawer" || (side.presentation === "docked" && side.view === "search"))
    )
      return {
        ...base,
        screen: side.view === "search" ? "search" : "tasks-" + side.view,
        overlay: "sidebar",
        visibleIds: visibleIds("sidebar"),
      };
    const request = activeRequest();
    if (request) return { ...base, screen: "request", overlay: "request", focusedId: request };
    if (blocked()) return { ...base, screen: "dialog", overlay: "dialog" };
    if (settings) {
      const view = settingsView(settings.pathname);
      return { ...base, ...view, visibleIds: visibleIds(view.screen) };
    }
    if (placeInFront())
      return { ...base, screen: tabId ? "tab" : "new-tab", visibleIds: visibleIds("sidebar") };
    const custom = page.current;
    if (custom)
      return {
        ...base,
        screen: custom.screen,
        viewKey: location.key + "/" + (custom.viewKey ?? ""),
        ...(custom.focusedId ? { focusedId: custom.focusedId } : {}),
        visibleIds: custom.visibleIds ?? visibleIds(custom.screen, "sidebar"),
        actionLabels: Object.fromEntries(
          Object.entries(custom.actions ?? {})
            .filter(([name]) => actions.includes(name))
            .map(([name, action]) => [name, action.label]),
        ),
      };
    const view = conversationView(location, owner, threadId);
    const draftKey =
      (threadId || location.pathname === "/") &&
      composerDraftKeyFor(
        snapshot.deploymentId,
        snapshot.user?.id,
        threadId
          ? { kind: "thread", threadId }
          : {
              kind: "task",
              draftId: new URLSearchParams(location.search).get("draft") ?? homeDraftId,
            },
      );
    const draft = draftKey && composerDrafts.read(draftKey);
    return {
      ...base,
      ...view,
      visibleIds: visibleIds(view.screen, "sidebar"),
      ...(draftKey ? { draft: !!draft && holdsContent(draft) } : {}),
    };
  }

  function move(target: WorkspaceNavigation): boolean {
    if (!foreground()) return false;
    if (target.kind === "action") {
      const action = localActions().get(target.action);
      if (!action) return false;
      action();
      return true;
    }
    if (file || blocked()) return false;
    const side = sidebar.current;
    if (!settings && side && side.presentation !== "hidden") {
      if (side.view === "search") side.closeSearch();
      if (side.presentation === "drawer") side.closeDrawer();
    }
    if (target.kind === "agent") {
      dock.show();
      nav.openConversation(agentViewPath(target.connectionId));
      return true;
    }
    const { destination } = target;
    if (destination.kind !== "tab" && destination.kind !== "attachment") dock.show();
    const open = () => openReference(destination);
    if (destination.kind === "task")
      cursor.show({ kind: "thread", threadId: destination.threadId }, true, open);
    else if (destination.kind === "tab") cursor.show({ kind: "place", destination }, true, open);
    else open();
    return true;
  }
  const voice = useVoiceRuntime(hostClient, dictation, currentView, move);
  const register = useCallback(
    (visible: PageView) => {
      page.current = visible;
      // Child layout effects run before the shell commits the new route to the controller.
      queueMicrotask(() => {
        if (page.current === visible) voice?.refreshContext();
      });
      return () => {
        if (page.current !== visible) return;
        page.current = null;
        queueMicrotask(() => {
          if (!page.current) voice?.refreshContext();
        });
      };
    },
    [voice],
  );
  useLayoutEffect(() => {
    voice?.refreshContext();
  }, [voice, location.key, settings?.key, dock.open, file]);
  const personShowPort = useRef<(message: PersonShowMessage) => void>(() => undefined);
  personShowPort.current = (message) => {
    const match = /^\/tasks\/([^/]+)/.exec(location.pathname);
    // The composer is where the person asked; any other field is work in progress.
    const field = document.activeElement?.closest(
      'input, textarea, [contenteditable]:not([contenteditable="false"]), iframe',
    );
    const editing = field && !field.hasAttribute("data-composer-input");
    // A Run's own conversation shows only to a focused window, on screen or under
    // a place; a voice call's agent shows to the person talking to it, even while
    // a page holds focus.
    const focused = document.hasFocus();
    const snapshot = hostClient.getSnapshot();
    const call = voice?.call() ?? null;
    const shown = handlePersonShow(
      snapshot,
      message,
      {
        foreground: document.visibilityState === "visible",
        call,
        threadId: focused && !editing && match ? decodeURIComponent(match[1]!) : null,
      },
      (target) =>
        cursor.show(target, personShowFromCall(message, call), () => {
          // A shown place opens in the workspace, closing Settings if it is open over it.
          if (target.kind === "place") nav.showPlace(target.destination, { byPerson: true });
          else if (target.kind === "thread") nav.openConversation(nav.threadPath(target.threadId));
          else nav.openConversation("/");
        }),
    );
    if (shown) voice?.showed(message);
  };
  useEffect(
    () => hostClient.subscribePersonShow((message) => personShowPort.current(message)),
    [hostClient],
  );

  return (
    <VoiceContext value={voice}>
      <ObserveWorkspace voice={voice} locationKey={settings?.key ?? location.key} />
      {cursor.layer}
      <PageViewContext value={register}>{children}</PageViewContext>
      {file ? (
        <FileViewer
          client={hostClient}
          input={file}
          onClose={() => setFile(null)}
          threadId={null}
        />
      ) : null}
    </VoiceContext>
  );
}

function conversationView(
  location: Location,
  owner: ReturnType<typeof workOwnerAt>,
  threadId: string | null,
) {
  if (threadId) return { screen: "task", focusedId: threadId };
  if (owner?.kind === "agent") return { screen: "agent", focusedId: owner.connectionId };
  const { pathname } = location;
  if (pathname === "/") return { screen: "home" };
  if (pathname === "/voice" || owner?.kind === "task") return { screen: "voice-history" };
  if (pathname === "/apps") return { screen: "apps" };
  if (pathname === "/automations") return { screen: "automations" };
  if (pathname.startsWith("/automations/")) return { screen: "automation" };
  return { screen: "workspace" };
}
