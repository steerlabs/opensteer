import {
  dialog,
  Menu,
  type BaseWindow,
  type Input,
  type MenuItemConstructorOptions,
  type WebContents,
} from "electron";
import type {
  DesktopForwardedKey,
  DesktopUpdateState,
  DesktopPersonalTabCommand,
} from "@opensteer/protocol/desktop";
import { desktopUpdateRestartWarning } from "@opensteer/client/settings";
import { desktopBridgeChannels } from "../bridge/desktop-bridge-channels.js";
import type { DesktopHomeUiState } from "../home-ui/desktop-home-ui.js";
import { pointMenu, type DesktopPointSettings } from "./point.js";
import { desktopQuitShortcut } from "./electron-window.js";

type ShortcutInput = Pick<Input, "alt" | "control" | "key" | "meta" | "shift">;

/** The workspace tab command a chord names, matching the Tabs and File menu accelerators. */
export function workspaceTabCommand(input: ShortcutInput): DesktopPersonalTabCommand | null {
  const command = process.platform === "darwin" ? input.meta : input.control;
  const key = input.key.toLowerCase();
  if (command && input.alt && !input.shift && ["arrowleft", "arrowright"].includes(key))
    return { type: key === "arrowleft" ? "previous-tab" : "next-tab" };
  if (command && input.shift && !input.alt) {
    if (key === "[" || key === "{") return { type: "previous-tab" };
    if (key === "]" || key === "}") return { type: "next-tab" };
  }
  if (input.alt) return null;
  if (input.control && key === "tab") return { type: input.shift ? "previous-tab" : "next-tab" };
  if (command && input.shift && key === "t") return { type: "reopen-closed-tab" };
  if (!command || input.shift) return null;
  if (key === "t") return { type: "new-tab" };
  if (key === "w") return { type: "close-tab" };
  const index = Number(key);
  return Number.isInteger(index) && index >= 1 && index <= 9 ? { type: "select-tab", index } : null;
}

export function sendWorkspaceTabCommand(contents: WebContents, command: DesktopPersonalTabCommand) {
  if (contents.isDestroyed()) return;
  // Leave the website before the next keystroke, even while the start page is mounting.
  if (command.type === "new-tab") contents.focus();
  contents.send(desktopBridgeChannels.workspaceTabCommand, command);
}

/**
 * A menu accelerator cannot say its key is held down, so a held ⌘W is sent from here, marked: it
 * must never count as the second press that closes a pinned tab.
 */
export function sendHeldTabClose(contents: WebContents) {
  contents.on("before-input-event", (event, input) => {
    if (input.type !== "keyDown" || !input.isAutoRepeat) return;
    if (workspaceTabCommand(input)?.type !== "close-tab") return;
    event.preventDefault();
    sendWorkspaceTabCommand(contents, { type: "close-tab", held: true });
  });
}

/** Chords a natively shown page never receives, as in a browser. */
export function desktopBrowserAppShortcut(input: Input): boolean {
  const command = process.platform === "darwin" ? input.meta : input.control;
  const key = input.key.toLowerCase();
  // Settings has no menu accelerator to catch the shortcut after page dispatch.
  if (key === ",") return command && input.meta !== input.control && !input.alt && !input.shift;
  return (
    workspaceTabCommand(input) !== null ||
    desktopQuitShortcut(input, process.platform) ||
    key === "f6" ||
    (input.control && key === "tab") ||
    (command &&
      ((!input.alt &&
        ["t", "w", "n", "l", ".", "1", "2", "3", "4", "5", "6", "7", "8", "9"].includes(key)) ||
        (input.alt && ["arrowup", "arrowdown"].includes(key))))
  );
}

export function desktopBrowserAppFocusShortcut(input: DesktopForwardedKey): boolean {
  return (
    input.key === "F6" ||
    ((process.platform === "darwin" ? input.meta : input.ctrl) &&
      !input.alt &&
      ["l", "f", "k", "n", "t"].includes(input.key.toLowerCase()))
  );
}

const desktopUpdateMenuIds = [
  "check-for-updates",
  "download-update",
  "downloading-update",
  "restart-to-update",
] as const;

/** The one update item the app menu shows for this state, and whether it is enabled. */
export function desktopUpdateMenuItem(state: DesktopUpdateState): {
  readonly id: (typeof desktopUpdateMenuIds)[number];
  readonly enabled: boolean;
} {
  if (state.reservedBy === "remote") {
    return {
      id:
        state.status === "downloading"
          ? "downloading-update"
          : state.status === "downloaded"
            ? "restart-to-update"
            : state.status === "available"
              ? "download-update"
              : "check-for-updates",
      enabled: false,
    };
  }
  switch (state.status) {
    case "available":
      return { id: "download-update", enabled: true };
    case "downloading":
      return { id: "downloading-update", enabled: false };
    case "downloaded":
      return { id: "restart-to-update", enabled: !state.preparing };
    case "error":
      return state.failed === "download"
        ? { id: "download-update", enabled: true }
        : { id: "check-for-updates", enabled: true };
    default:
      return { id: "check-for-updates", enabled: state.status !== "checking" };
  }
}

/** Shows the state's update item in the app menu and hides the others. */
export function showDesktopUpdateMenuItem(menu: Menu | null, state: DesktopUpdateState): void {
  const shown = desktopUpdateMenuItem(state);
  for (const id of desktopUpdateMenuIds) {
    const item = menu?.getMenuItemById(id);
    if (!item) continue;
    item.visible = id === shown.id;
    if (id !== "downloading-update") item.enabled = id === shown.id && shown.enabled;
  }
}

/** The same question for an update found by a check and one already in the menu. Rejects unasked. */
export async function offerDesktopUpdate({
  release = "The update",
  restart,
  download,
}: {
  readonly release?: string;
  readonly restart: () => void;
  readonly download?: () => void;
}) {
  const buttons = download
    ? ["Download and Restart", "Download", "Later"]
    : ["Restart to Update", "Later"];
  const { response } = await dialog.showMessageBox({
    type: "info",
    message: download ? `${release} is available` : `${release} is ready to install`,
    detail: desktopUpdateRestartWarning,
    buttons,
    defaultId: buttons.length - 1,
    cancelId: buttons.length - 1,
  });
  if (response === 0) restart();
  else if (response === 1) download?.();
}

interface UpdateActions {
  readonly check: () => void;
  readonly download: () => void;
  readonly restart: () => void;
  /** The question before a restart couldn't be asked, so nothing restarts. */
  readonly restartUnasked: (error: unknown) => void;
}

function updateItems(updates: UpdateActions): MenuItemConstructorOptions[] {
  return [
    { id: "check-for-updates", label: "Check for Updates…", click: updates.check },
    { id: "download-update", label: "Download Update…", visible: false, click: updates.download },
    { id: "downloading-update", label: "Downloading Update…", visible: false, enabled: false },
    {
      id: "restart-to-update",
      label: "Restart to Update",
      visible: false,
      click: () =>
        void offerDesktopUpdate({ restart: updates.restart }).catch(updates.restartUnasked),
    },
  ];
}

/** Keep recovery reachable even when the selected build cannot be downloaded or started. */
export function showDesktopHomeUiMenu(menu: Menu | null, state: DesktopHomeUiState): void {
  const visible = (id: string, value: boolean) => {
    const item = menu?.getMenuItemById(id);
    if (item) item.visible = value;
  };
  visible("standard-opensteer", !!state.activeBuildId);
  visible("restore-opensteer", !state.activeBuildId && !!state.restoreBuildId);
  visible("interface-settings", !!state.deploymentId);
}

interface HomeUiActions {
  readonly useStandard: () => void;
  readonly settings: (restore: boolean) => void;
  readonly reload: () => void;
}

function homeUiItems(homeUi: HomeUiActions): MenuItemConstructorOptions[] {
  return [
    {
      id: "standard-opensteer",
      label: "Use Standard…",
      visible: false,
      click: homeUi.useStandard,
    },
    {
      id: "restore-opensteer",
      label: "Use Custom",
      visible: false,
      click: () => homeUi.settings(true),
    },
    {
      id: "interface-settings",
      label: "Interface Settings…",
      visible: false,
      click: () => homeUi.settings(false),
    },
    { id: "reload-home-ui", label: "Reload Opensteer", click: homeUi.reload },
  ];
}

/**
 * Workspace tab accelerators reach the workspace even when a field or live
 * page has focus. Browser accelerators run after Chromium gives the focused
 * page first refusal.
 */
export function createDesktopApplicationMenu(options: {
  readonly exit?: { visible: boolean; forget: () => void };
  readonly displayName?: string;
  readonly updates?: UpdateActions;
  readonly quit?: () => void;
  readonly workspaceContents: (window: BaseWindow) => WebContents | null;
  readonly pointSettings?: DesktopPointSettings;
  readonly browserKey?: (key: DesktopForwardedKey) => void;
  readonly homeUi?: HomeUiActions;
}): Menu {
  const mac = process.platform === "darwin";
  const name = options.displayName ?? "Opensteer";
  const quitItems: MenuItemConstructorOptions[] = options.quit
    ? [
        {
          id: "quit",
          label: `Quit ${name}`,
          accelerator: "CommandOrControl+Q",
          click: options.quit,
        },
      ]
    : [{ role: "quit", label: `Quit ${name}` }];
  const command = (
    label: string,
    accelerator: string,
    value: DesktopPersonalTabCommand,
  ): MenuItemConstructorOptions => ({
    label,
    accelerator,
    click: (_item, window) => {
      const contents = window && !window.isDestroyed() ? options.workspaceContents(window) : null;
      if (contents) sendWorkspaceTabCommand(contents, value);
    },
  });
  const browserKey = options.browserKey;
  const browser = (
    label: string,
    accelerator: string,
    key: string,
    code: string,
    shift = false,
  ): MenuItemConstructorOptions => ({
    label,
    accelerator,
    click: () =>
      browserKey?.({
        key,
        code,
        shift,
        meta: mac && key !== "Escape",
        ctrl: !mac && key !== "Escape",
        alt: false,
      }),
  });
  return Menu.buildFromTemplate([
    ...(mac
      ? [
          {
            role: "appMenu" as const,
            label: name,
            ...(options.updates || options.quit || options.exit
              ? {
                  submenu: [
                    {
                      role: "about" as const,
                      label: `About ${name}`,
                    },
                    ...(options.exit
                      ? [
                          {
                            id: "forget-browser-exit",
                            label: "Remove Browser Exit from This Mac",
                            visible: options.exit.visible,
                            click: options.exit.forget,
                          },
                        ]
                      : []),
                    ...(options.updates ? updateItems(options.updates) : []),
                    { type: "separator" as const },
                    { role: "services" as const },
                    { type: "separator" as const },
                    { role: "hide" as const, label: `Hide ${name}` },
                    { role: "hideOthers" as const },
                    { role: "unhide" as const },
                    { type: "separator" as const },
                    ...quitItems,
                  ],
                }
              : {}),
          },
        ]
      : []),
    {
      label: "File",
      submenu: [
        command("New Tab", "CommandOrControl+T", { type: "new-tab" }),
        ...(options.pointSettings ? pointMenu(options.pointSettings) : []),
        {
          ...command("Reopen Closed Tab", "CommandOrControl+Shift+T", {
            type: "reopen-closed-tab",
          }),
          id: "reopen-closed-tab",
          visible: false,
          enabled: false,
        },
        command("Close Tab", "CommandOrControl+W", { type: "close-tab" }),
        ...(mac ? [] : quitItems),
      ],
    },
    { role: "editMenu" },
    ...(options.homeUi ? [{ label: "View", submenu: homeUiItems(options.homeUi) }] : []),
    ...(browserKey
      ? [
          {
            label: "Browser",
            submenu: [
              browser("Open Location", "CommandOrControl+L", "l", "KeyL"),
              browser("Reload", "CommandOrControl+R", "r", "KeyR"),
              {
                ...browser("Reload Without Cache", "CommandOrControl+Shift+R", "R", "KeyR", true),
                id: "browser-hard-reload",
                enabled: false,
              },
              browser("Back", "CommandOrControl+[", "[", "BracketLeft"),
              browser("Forward", "CommandOrControl+]", "]", "BracketRight"),
              browser("Find", "CommandOrControl+F", "f", "KeyF"),
              browser("Find Next", "CommandOrControl+G", "g", "KeyG"),
              browser("Find Previous", "CommandOrControl+Shift+G", "G", "KeyG", true),
              browser("Search", "CommandOrControl+K", "k", "KeyK"),
              browser("Toggle Sidebar", "CommandOrControl+\\", "\\", "Backslash"),
              browser("Toggle Sidebar", "CommandOrControl+S", "s", "KeyS"),
              browser("Copy Link", "CommandOrControl+Shift+C", "C", "KeyC", true),
              browser("Stop", "Escape", "Escape", "Escape"),
            ],
          },
        ]
      : []),
    {
      label: "Tabs",
      submenu: [
        command("Next Tab", "Control+Tab", { type: "next-tab" }),
        command("Previous Tab", "Control+Shift+Tab", { type: "previous-tab" }),
        command("Next Tab", "CommandOrControl+Alt+Right", { type: "next-tab" }),
        command("Previous Tab", "CommandOrControl+Alt+Left", { type: "previous-tab" }),
        command("Next Tab", "CommandOrControl+Shift+]", { type: "next-tab" }),
        command("Previous Tab", "CommandOrControl+Shift+[", { type: "previous-tab" }),
        { type: "separator" },
        ...Array.from({ length: 9 }, (_, offset) => {
          const index = offset + 1;
          return command(index === 9 ? "Last Tab" : `Tab ${index}`, `CommandOrControl+${index}`, {
            type: "select-tab",
            index,
          });
        }),
      ],
    },
    { role: "windowMenu" },
  ]);
}
