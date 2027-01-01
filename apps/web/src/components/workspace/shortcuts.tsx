import { useEffect, useRef } from "react";
import type { DesktopForwardedKey, DesktopPersonalTabCommand } from "@opensteer/protocol/desktop";
import { useLocation, useNavigate } from "react-router";
import {
  listedRowThreadId,
  workspaceBrowsers,
  tabAtShortcut,
  tabBeside,
  taskList,
  type HostClient,
} from "@opensteer/client/host";
import { desktopBridge } from "../../desktop/desktop-bridge.js";
import { fromLivePage, typingTarget } from "../../ui-utils.js";
import { Dialog } from "../dialog.js";
import { usePopUps } from "../pop-up.js";
import { act, popUpFailure } from "../use-action.js";
import { copyLink } from "./copy-link.js";
import { destinationPlaceKey, isSetupPath, taskAt, useSettingsOpen } from "./navigation.js";
import { useTabKeyCloser } from "./tab-closer.js";
import { useWorkspace } from "./workspace-context.js";

type WorkspaceAction =
  "search" | "sidebar" | "copy-link" | "new-task" | "task" | "computer" | "settings" | "help";
type ShortcutKey = Pick<
  KeyboardEvent,
  "key" | "code" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey"
>;

interface Chord {
  readonly label: string;
  readonly key: string | RegExp;
  readonly code?: string;
  readonly command?: boolean;
  readonly control?: boolean;
  readonly alt?: boolean;
  readonly shift?: boolean | "either";
  readonly desktop?: boolean;
}

interface Shortcut {
  readonly description: string;
  readonly chords: readonly Chord[];
  readonly desktop?: boolean;
  readonly page?: boolean;
  readonly action?: WorkspaceAction;
  readonly tab?: Exclude<DesktopPersonalTabCommand["type"], "open-web-url">;
}

export const shortcuts: readonly Shortcut[] = [
  {
    description: "New tab",
    chords: [{ label: "⌘T", key: "t", command: true }],
    desktop: true,
    tab: "new-tab",
  },
  {
    description: "Close the tab",
    chords: [{ label: "⌘W", key: "w", command: true }],
    desktop: true,
    tab: "close-tab",
  },
  {
    description: "Reopen the tab you closed",
    chords: [{ label: "⌘⇧T", key: "t", command: true, shift: true }],
    desktop: true,
    tab: "reopen-closed-tab",
  },
  {
    description: "Next tab",
    chords: [
      { label: "⌃Tab", key: "tab", control: true },
      { label: "⌥⌘→", key: "arrowright", command: true, alt: true },
      { label: "⌘⇧]", key: /^[\]}]$/u, code: "BracketRight", command: true, shift: true },
    ],
    desktop: true,
    tab: "next-tab",
  },
  {
    description: "Previous tab",
    chords: [
      { label: "⌃⇧Tab", key: "tab", control: true, shift: true },
      { label: "⌥⌘←", key: "arrowleft", command: true, alt: true },
      { label: "⌘⇧[", key: /^[[{]$/u, code: "BracketLeft", command: true, shift: true },
    ],
    desktop: true,
    tab: "previous-tab",
  },
  {
    description: "Go to that tab (⌘9 is the last)",
    chords: [{ label: "⌘1 – ⌘9", key: /^[1-9]$/u, command: true }],
    desktop: true,
    tab: "select-tab",
  },
  {
    description: "Go to the address bar",
    chords: [{ label: "⌘L", key: "l", command: true }],
    desktop: true,
    page: true,
  },
  {
    description: "Reload, or reload without the cache",
    chords: [
      { label: "⌘R", key: "r", command: true },
      { label: "⌘⇧R", key: "r", command: true, shift: true },
    ],
    desktop: true,
    page: true,
  },
  {
    description: "Back or forward",
    chords: [
      { label: "⌘[", key: "[", command: true },
      { label: "⌘]", key: "]", command: true },
    ],
    desktop: true,
    page: true,
  },
  {
    description: "Find next or previous match",
    chords: [
      { label: "⌘G", key: "g", command: true },
      { label: "⌘⇧G", key: "g", command: true, shift: true },
    ],
    desktop: true,
    page: true,
  },
  {
    description: "Copy current link",
    chords: [{ label: "⌘⇧C", key: "c", command: true, shift: true }],
    desktop: true,
    action: "copy-link",
  },
  {
    description: "Search tasks",
    chords: [{ label: "⌘K", key: "k", command: true }],
    action: "search",
  },
  {
    description: "New task",
    chords: [{ label: "⌘N", key: "n", command: true }],
    action: "new-task",
  },
  {
    description: "Previous or next task",
    chords: [
      { label: "⌥⌘↑", key: "arrowup", command: true, alt: true },
      { label: "⌥⌘↓", key: "arrowdown", command: true, alt: true },
    ],
    action: "task",
  },
  {
    description: "Find in the page or the conversation you’re in",
    chords: [{ label: "⌘F", key: "f", command: true }],
    page: true,
  },
  {
    description: "Show or hide the computer",
    chords: [{ label: "⌘.", key: ".", command: true }],
    action: "computer",
  },
  {
    description: "Collapse or expand the sidebar",
    chords: [
      { label: "⌘\\", key: "\\", command: true },
      { label: "⌘S", key: "s", command: true, desktop: true },
    ],
    action: "sidebar",
  },
  {
    description: "Move between the page and the conversation",
    chords: [
      { label: "F6", key: "f6" },
      { label: "⇧F6", key: "f6", shift: true },
    ],
    page: true,
  },
  {
    description: "Close what is open",
    chords: [{ label: "Esc", key: "escape" }],
    page: true,
  },
  {
    description: "Settings",
    chords: [{ label: "⌘,", key: ",", command: true }],
    action: "settings",
  },
  {
    description: "Keyboard shortcuts",
    chords: [{ label: "?", key: "?", shift: "either" }],
    action: "help",
  },
];

function matches(chord: Chord, event: ShortcutKey): boolean {
  const key = event.key.toLowerCase();
  return (
    (chord.control
      ? event.ctrlKey && !event.metaKey
      : (event.metaKey || event.ctrlKey) === (chord.command ?? false)) &&
    event.altKey === (chord.alt ?? false) &&
    (chord.shift === "either" || event.shiftKey === (chord.shift ?? false)) &&
    ((typeof chord.key === "string" ? key === chord.key : chord.key.test(key)) ||
      (chord.code !== undefined && chord.code === event.code))
  );
}

export function workspaceActionForKey(
  event: ShortcutKey,
  desktop: boolean,
): WorkspaceAction | null {
  return (
    shortcuts.find(
      (row) =>
        row.action &&
        (desktop || !row.desktop) &&
        row.chords.some((chord) => (desktop || !chord.desktop) && matches(chord, event)),
    )?.action ?? null
  );
}

export function workspaceTabKey(event: ShortcutKey): DesktopPersonalTabCommand | null {
  const type = shortcuts.find(
    (row) => row.tab && row.chords.some((chord) => matches(chord, event)),
  )?.tab;
  if (type === "select-tab") return { type, index: Number(event.key) };
  return type ? { type } : null;
}

export function isBrowserPageKey(event: ShortcutKey): boolean {
  return shortcuts.some((row) => row.page && row.chords.some((chord) => matches(chord, event)));
}

export function forwardedShortcutKey(key: DesktopForwardedKey): ShortcutKey {
  return {
    key: key.key,
    code: key.code,
    altKey: key.alt,
    ctrlKey: key.ctrl,
    metaKey: key.meta,
    shiftKey: key.shift,
  };
}

/** Workspace chords have one listener for DOM keys and one for desktop menu keys. */
export function useWorkspaceShortcuts({
  desktop,
  hostClient,
  onNewTab,
  onShowShortcuts,
}: {
  readonly desktop: boolean;
  readonly hostClient: HostClient;
  readonly onNewTab: () => void;
  readonly onShowShortcuts: () => void;
}) {
  const { nav, selection, sidebar, startPage } = useWorkspace();
  const requestClose = useTabKeyCloser();
  const popUps = usePopUps();
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const settingsOpen = useSettingsOpen();
  const state = useRef({
    nav,
    navigate,
    onNewTab,
    onShowShortcuts,
    pathname,
    requestClose,
    selection,
    settingsOpen,
    sidebar,
    startPage,
  });
  state.current = {
    nav,
    navigate,
    onNewTab,
    onShowShortcuts,
    pathname,
    requestClose,
    selection,
    settingsOpen,
    sidebar,
    startPage,
  };

  useEffect(() => {
    const execute = (command: DesktopPersonalTabCommand) => {
      const { nav, onNewTab, pathname, requestClose, selection, settingsOpen, startPage } =
        state.current;
      if (settingsOpen) {
        if (command.type === "close-tab") nav.leaveSettings();
        return;
      }
      if (isSetupPath(pathname)) return;
      const { tabs } = hostClient.getSnapshot();
      const shownKey =
        selection.kind === "place" ? destinationPlaceKey(selection.destination) : null;
      switch (command.type) {
        case "new-tab":
          onNewTab();
          return;
        case "reopen-closed-tab": {
          const show = nav.beginPlaceOperation({ byPerson: true });
          void act(
            hostClient,
            { label: "reopen the tab", done: "reopened", happened: "the tab reopened" },
            () => workspaceBrowsers(hostClient).reopenTab(),
          ).then((tab) => show({ kind: "tab", tabId: tab.tabId }), popUpFailure(popUps));
          return;
        }
        case "close-tab":
          if (selection.kind === "launcher") startPage.leave();
          else if (shownKey && tabs.get(shownKey)) requestClose({ key: shownKey }, command.held);
          return;
        case "next-tab":
        case "previous-tab": {
          const next = tabBeside(tabs.strip, shownKey, command.type === "previous-tab" ? -1 : 1);
          if (next) nav.showPlace({ kind: "tab", tabId: next }, { byPerson: true });
          return;
        }
        case "select-tab": {
          const tabId = tabAtShortcut(tabs.strip, command.index);
          if (tabId) nav.showPlace({ kind: "tab", tabId }, { byPerson: true });
        }
      }
    };

    const run = (key: ShortcutKey, target: EventTarget | null): boolean => {
      const action = workspaceActionForKey(key, desktop);
      if (!action) return false;
      const { nav, navigate, onShowShortcuts, pathname, selection, settingsOpen, sidebar } =
        state.current;
      if (settingsOpen) {
        // Settings is already open; ⌘N leaves it for a new task.
        if (action === "settings") return true;
        if (action !== "new-task") return false;
        nav.openConversation("/");
        return true;
      }
      if (action === "settings") {
        void navigate("/settings/general");
        return true;
      }
      if (isSetupPath(pathname)) return false;
      switch (action) {
        case "search":
          sidebar.openSearch();
          break;
        case "sidebar":
          sidebar.toggle();
          break;
        case "copy-link": {
          // Only respect workspace DOM selection when the workspace document actually holds focus;
          // a stale selection there must not block copying a focused native page's URL.
          if (selection.kind !== "place" || (document.hasFocus() && hasSelectedText()))
            return false;
          const tabId = destinationPlaceKey(selection.destination);
          if (hostClient.getSnapshot().tabs.get(tabId)?.kind !== "page") return false;
          const controller = workspaceBrowsers(hostClient).forTab(tabId);
          if (controller.hosted) {
            const page = controller.hosted
              .getSnapshot()
              .tabs.find((tab) => tab.id === controller.hosted?.guest(tabId));
            const url = page?.committedUrl || page?.url;
            if (!url || !/^https?:\/\//iu.test(url)) return false;
            void copyLink(url, popUps);
            return true;
          }
          const viewer = controller.tabViewer(tabId);
          if (viewer?.kind !== "page") return false;
          const url = controller.getSnapshot(viewer.sessionId, tabId)?.url;
          if (!url || !/^https?:\/\//iu.test(url)) return false;
          void copyLink(url, popUps);
          break;
        }
        case "new-task":
          nav.openConversation("/");
          break;
        case "task": {
          const snapshot = hostClient.getSnapshot();
          const list = taskList(snapshot);
          const order = [...list.chats, ...list.open].map((row) => row.threadId);
          const open = taskAt(pathname);
          const at = open ? order.indexOf(listedRowThreadId(snapshot, open)) : -1;
          const next = order[at + (key.key.toLowerCase() === "arrowup" ? -1 : 1)];
          if (next === undefined) return false;
          nav.openConversation(nav.threadPath(next));
          break;
        }
        case "computer":
          if (selection.kind === "talk") {
            const { tabs } = hostClient.getSnapshot();
            nav.showComputer((destination) => !!tabs.get(destinationPlaceKey(destination)));
          } else nav.hideComputer();
          break;
        case "help":
          if (typingTarget(target)) return false;
          onShowShortcuts();
          break;
      }
      return true;
    };

    const bridge = desktop ? desktopBridge() : null;
    const nativeCommands = bridge?.onPersonalTabCommand?.(execute);
    const nativeKeys = bridge?.browserPresentation?.onEvent((event) => {
      if (event.type === "key" && !event.autofillOnly)
        run(forwardedShortcutKey(event.key), document.activeElement);
    });
    const handle = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing) return;
      // Native accelerators own tab chords. The DOM fallback also runs before remote input.
      const tabCommand = desktop && !nativeCommands ? workspaceTabKey(event) : null;
      if (tabCommand) execute(tabCommand);
      else if ((fromLivePage(event) && !beforePage(event)) || !run(event, event.target)) return;
      event.preventDefault();
      event.stopPropagation();
    };
    window.addEventListener("keydown", handle, true);
    return () => {
      nativeCommands?.();
      nativeKeys?.();
      window.removeEventListener("keydown", handle, true);
    };
  }, [desktop, hostClient, popUps]);
}

/** What waits for a page to come takes only the typing: these chords are the workspace's. */
function beforePage(event: KeyboardEvent): boolean {
  return (
    (event.ctrlKey || event.metaKey) &&
    event.target instanceof Element &&
    event.target.closest('[data-live-page="waiting"]') !== null
  );
}

function hasSelectedText(): boolean {
  if (document.getSelection()?.isCollapsed === false) return true;
  const field = document.activeElement;
  return (
    (field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement) &&
    field.selectionStart !== field.selectionEnd
  );
}

/** Every shortcut, in one quiet list: the browser's keys beside Opensteer's own. */
export function ShortcutsHelp({
  desktop,
  onClose,
}: {
  readonly desktop: boolean;
  readonly onClose: () => void;
}) {
  const opensteer = shortcuts.filter((row) => !row.desktop);
  const groups = desktop
    ? [
        { title: "Tabs and pages", rows: shortcuts.filter((row) => row.desktop && !row.action) },
        { title: "Opensteer", rows: shortcuts.filter((row) => !row.desktop || row.action) },
      ]
    : [{ title: null, rows: opensteer }];
  return (
    <Dialog
      labelledBy="shortcuts-title"
      onClose={onClose}
      title="Keyboard shortcuts"
      wide={desktop}
    >
      <div className="shortcuts">
        {groups.map((group) => (
          <section className="shortcuts__group" key={group.title ?? "shortcuts"}>
            {group.title ? <h3 className="shortcuts__title">{group.title}</h3> : null}
            <dl className="shortcuts__list">
              {group.rows.map(({ chords, description }) => (
                <div className="shortcuts__row" key={description}>
                  <dt>
                    {chords
                      .filter((chord) => desktop || !chord.desktop)
                      .map(({ label }) => (
                        <kbd key={label}>{label}</kbd>
                      ))}
                  </dt>
                  <dd>{description}</dd>
                </div>
              ))}
            </dl>
          </section>
        ))}
      </div>
      {desktop ? null : (
        <p className="shortcuts__note">
          The browser keeps ⌘T, ⌘W and its tab keys; the Opensteer app for your computer uses them
          for tabs here.
        </p>
      )}
    </Dialog>
  );
}
