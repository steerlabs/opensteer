import { randomUUID } from "node:crypto";
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  dialog,
  screen,
  type GlobalShortcut,
  type Menu,
  type BrowserWindow,
  type MenuItemConstructorOptions,
  type WebContents,
} from "electron";
import type { DeploymentId } from "@opensteer/core";
import {
  DesktopPointShortcutSchema,
  DesktopPointStateSchema,
  type DesktopPointShortcut,
  type DesktopPointState,
  type DesktopPointSubscription,
} from "@opensteer/protocol/desktop";
import type { ComputerUseService } from "../computer-use/computer-use-service.js";
import { desktopBridgeChannels } from "../bridge/desktop-bridge-channels.js";
import { admittedDesktopUi } from "./app-protocol.js";
import { desktopPanelOptions } from "./auxiliary-window.js";

type Receiver = DesktopPointSubscription & { sender: WebContents; frame: Electron.WebFrameMain };
interface Options {
  settings: Pick<DesktopPointSettings, "state">;
  computer: Pick<ComputerUseService, "permissions" | "requestPermissions" | "pickPoint">;
  home: () => DeploymentId | null;
  admits: (origin: string) => boolean;
  locked: () => boolean;
  prepare: () => Promise<void>;
  show: () => void;
  workspaceFocused: () => boolean;
  openSettings: () => Promise<void>;
}

function clamp(value: number, min: number, max: number) {
  return Math.max(min, Math.min(value, max));
}

export function pointBounds(
  area: Electron.Rectangle,
  at: Electron.Point,
  height = 156,
): Electron.Rectangle {
  const width = Math.min(440, area.width - 16);
  height = Math.min(height, area.height - 16);
  const below = at.y + 18;
  const maxY = area.y + area.height - height - 8;
  return {
    width,
    height,
    x: clamp(at.x - 28, area.x + 8, area.x + area.width - width - 8),
    y: clamp(below <= maxY ? below : at.y - 18 - height, area.y + 8, maxY),
  };
}

export function fitPointBounds(
  current: Electron.Rectangle,
  area: Electron.Rectangle,
  requestedHeight: number,
): Electron.Rectangle {
  const height = Math.min(clamp(requestedHeight, 96, 480), area.height - 16);
  return {
    width: current.width,
    height,
    x: clamp(current.x, area.x + 8, area.x + area.width - current.width - 8),
    y: Math.max(area.y + 8, current.y + current.height - height),
  };
}

// The subscription belongs to one document and one login. No renderer-facing
// method can initiate capture. A new login cannot collect a previous pick.
export class DesktopPoint {
  #receiver: Receiver | null = null;
  #opening: { name: string; receiver: Receiver; expires: number } | null = null;
  #ready: (() => void) | null = null;
  #panel: BrowserWindow | null = null;
  #panelShown = false;
  #revealTimer: ReturnType<typeof setTimeout> | undefined;
  #cancelOpen: (() => void) | null = null;
  #busy = false;
  #epoch = 0;

  private readonly options: Options;
  constructor(options: Options) {
    this.options = options;
  }

  subscribe(sender: WebContents, input: DesktopPointSubscription) {
    if (input.action === "listen") {
      this.clear();
      this.#receiver = { ...input, sender, frame: sender.mainFrame };
      this.#ready?.();
    } else if (
      this.#receiver?.generation === input.generation &&
      this.#receiver.deploymentId === input.deploymentId &&
      sender === this.#receiver.sender
    ) {
      if (input.action === "release") {
        this.clear();
        this.#receiver = null;
      } else if (this.#current(this.#receiver)) {
        if (input.action === "show") this.options.show();
        else if (input.action === "fit" && input.height !== undefined) this.#fit(input.height);
      }
    }
  }

  #fit(height: number) {
    const panel = this.#panel;
    if (!panel || panel.isDestroyed()) return;
    const current = panel.getBounds();
    const next = fitPointBounds(current, screen.getDisplayMatching(current).workArea, height);
    // Always in one step. AppKit's animated frame change holds this process's
    // run loop and makes the page re-lay out at every step, so the card's own
    // sheet motion stutters; the card animates in the compositor instead.
    panel.setBounds(next);
    this.#reveal();
  }

  #reveal() {
    const panel = this.#panel;
    if (this.#panelShown || !panel || panel.isDestroyed()) return;
    clearTimeout(this.#revealTimer);
    this.#panelShown = true;
    panel.show();
    panel.focus();
  }

  #current(receiver: Receiver) {
    return (
      (receiver === this.#receiver &&
        !receiver.sender.isDestroyed() &&
        receiver.frame === receiver.sender.mainFrame &&
        !receiver.frame.detached &&
        this.options.home() === receiver.deploymentId &&
        !this.options.locked() &&
        admittedDesktopUi(receiver.frame.url, this.options.admits, receiver.deploymentId)) ||
      null
    );
  }

  documentEnded(sender: WebContents) {
    if (this.#receiver?.sender !== sender) return;
    this.#receiver = null;
    this.clear();
  }

  clear() {
    this.#epoch++;
    this.#cancelOpen?.();
    this.#opening = null;
    clearTimeout(this.#revealTimer);
    this.#panelShown = false;
    this.#panel?.destroy();
    this.#panel = null;
    const receiver = this.#receiver;
    if (
      receiver &&
      !receiver.sender.isDestroyed() &&
      receiver.frame === receiver.sender.mainFrame &&
      !receiver.frame.detached
    )
      receiver.frame.send(desktopBridgeChannels.pointPicked, {
        generation: receiver.generation,
        crop: null,
        inWorkspace: false,
      });
  }

  // A blank, same-document React portal keeps exactly one Host client and one
  // outbox. Allow one unnamed-content child per pick from the bundled app only.
  openPanel(
    sender: WebContents,
    details: Electron.HandlerDetails,
  ): Electron.WindowOpenHandlerResponse | undefined {
    const permit = this.#opening;
    if (
      !permit ||
      sender !== permit.receiver.sender ||
      details.url !== "about:blank" ||
      details.frameName !== permit.name ||
      details.features ||
      Date.now() >= permit.expires ||
      this.#current(permit.receiver)?.kind !== "stock"
    )
      return;
    this.#opening = null;
    const at = screen.getCursorScreenPoint();
    this.#cancelOpen?.();
    const created = (window: BrowserWindow) => {
      this.#cancelOpen?.();
      if (!this.#current(permit.receiver)) {
        window.destroy();
        return;
      }
      window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
      window.webContents.on("will-navigate", (event) => event.preventDefault());
      window.webContents.on("will-frame-navigate", (event) => event.preventDefault());
      window.setVisibleOnAllWorkspaces(true, {
        visibleOnFullScreen: true,
        skipTransformProcessType: true,
      });
      if (process.platform === "darwin") window.setAlwaysOnTop(true, "floating");
      this.#panel = window;
      this.#panelShown = false;
      this.#revealTimer = setTimeout(() => {
        if (this.#current(permit.receiver)) this.#reveal();
      }, 150);
      window.once("closed", () => {
        if (this.#panel !== window) return;
        clearTimeout(this.#revealTimer);
        this.#panelShown = false;
        this.#panel = null;
      });
    };
    sender.once("did-create-window", created);
    const expiry = setTimeout(() => this.#cancelOpen?.(), 5000);
    this.#cancelOpen = () => {
      clearTimeout(expiry);
      sender.off("did-create-window", created);
      this.#cancelOpen = null;
    };
    return {
      action: "allow",
      overrideBrowserWindowOptions: {
        ...desktopPanelOptions(),
        ...pointBounds(screen.getDisplayNearestPoint(at).workArea, at),
        show: false,
        alwaysOnTop: true,
        focusable: true,
        resizable: false,
        maximizable: false,
        minimizable: false,
        hasShadow: true,
        roundedCorners: true,
        backgroundColor: "#00000000",
        ...(process.platform === "darwin"
          ? { vibrancy: "hud", visualEffectState: "active" }
          : { transparent: true }),
        title: "Point and ask",
      },
    };
  }

  async #needsScreenRecording(error: unknown) {
    if (typeof error !== "object" || error === null) return false;
    if ("screenRecording" in error && error.screenRecording !== "granted") return true;
    if (!("code" in error)) return false;
    if (error.code === "permission-required") return true;
    // Older pickers also report missing screen access as "unsupported".
    return (
      error.code === "unsupported" &&
      (await this.options.computer.permissions()).screenRecording !== "granted"
    );
  }

  async pick() {
    if (this.#busy || !this.options.settings.state().enabled || this.options.locked()) return;
    this.#busy = true;
    const inWorkspace = this.options.workspaceFocused();
    let delivered = false;
    try {
      await this.options.prepare();
      if (!this.#receiver || !this.#current(this.#receiver)) {
        await new Promise<void>((resolve) => {
          const timeout = setTimeout(resolve, 3500);
          this.#ready = () => {
            clearTimeout(timeout);
            resolve();
          };
        });
        this.#ready = null;
      }
      if (!this.options.settings.state().enabled) return;
      const receiver = this.#receiver;
      const authority = receiver && this.#current(receiver);
      if (!receiver || !authority) {
        if (this.options.locked()) return;
        this.options.show();
        await dialog.showMessageBox({
          message: "Open your workspace to use Point",
          detail: "Sign in and open a workspace that supports Point, then try again.",
        });
        return;
      }
      const epoch = this.#epoch;
      const current = () => epoch === this.#epoch && this.#current(receiver);
      this.#panel?.hide();
      const crop = await this.options.computer.pickPoint().catch(async (error: unknown) => {
        if (!(await this.#needsScreenRecording(error))) throw error;
        if (!current()) return;
        const { response } = await dialog.showMessageBox({
          message: "Allow Screen Recording to select an area",
          detail:
            "Opensteer Computer Use freezes the screen on this Mac. Only the area you choose goes to the composer.",
          buttons: ["Continue", "Cancel"],
          cancelId: 1,
        });
        if (response !== 0 || !current()) return;
        const permissions = await this.options.computer.requestPermissions("screen-recording");
        if (!current()) return;
        if (permissions.screenRecording !== "granted") {
          await this.options.openSettings();
          return;
        }
        return this.options.computer.pickPoint();
      });
      if (!crop || !current()) return;
      if (authority.kind === "home") {
        const { response } = await dialog.showMessageBox({
          message: crop.selectedText
            ? "Share this selected text with your custom interface?"
            : "Share this selection with your custom interface?",
          detail: crop.selectedText
            ? "This interface can read the selected text as soon as you share it."
            : "This interface can read the selected image as soon as you share it.",
          buttons: ["Share selection", "Cancel"],
          cancelId: 1,
        });
        if (response !== 0 || !current()) return;
        this.options.show();
      }
      const panel = authority.kind === "stock" && !this.#panel ? randomUUID() : undefined;
      if (panel) this.#opening = { name: panel, receiver, expires: Date.now() + 5000 };
      receiver.frame.send(desktopBridgeChannels.pointPicked, {
        generation: receiver.generation,
        crop,
        inWorkspace,
        ...(panel ? { panel } : {}),
      });
      delivered = true;
    } catch {
      if (!this.options.locked())
        await dialog.showMessageBox({
          message: "Couldn’t select an area",
          detail:
            "Check Screen Recording for Opensteer Computer Use and make sure this Mac is unlocked and available.",
        });
    } finally {
      this.#busy = false;
      if (this.#panelShown && this.#panel) {
        if (delivered) this.#panel.show();
        else if (!this.#panel.isVisible()) this.#panel.showInactive();
      }
    }
  }
}

const shortcuts = [
  ["Alt+Space", "⌥ Space"],
  ["Control+Alt+P", "⌃ ⌥ P"],
  ["", "Off"],
] as const;

const preferencesSchema = DesktopPointStateSchema.pick({ enabled: true, shortcut: true });
type Preferences = Pick<DesktopPointState, "enabled" | "shortcut">;

interface SettingsOptions {
  available: boolean;
  filePath: string;
  shortcutRegistrar: Pick<GlobalShortcut, "register" | "unregister">;
  signal: AbortSignal;
  pick: () => void;
  clear: () => void;
}

function savePreferences(file: string, preferences: Preferences) {
  const temporary = file + "." + randomUUID();
  try {
    writeFileSync(temporary, JSON.stringify(preferences), { flag: "wx", mode: 0o600 });
    renameSync(temporary, file);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
}

function loadPreferences(file: string): Preferences {
  const defaults: Preferences = { enabled: true, shortcut: "Alt+Space" };
  try {
    return preferencesSchema.parse(JSON.parse(readFileSync(file, "utf8")));
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) return defaults;
  }
  const legacy = path.join(path.dirname(file), "point-shortcut");
  let shortcut: DesktopPointShortcut;
  try {
    shortcut = DesktopPointShortcutSchema.parse(readFileSync(legacy, "utf8"));
  } catch {
    return defaults;
  }
  const migrated = { enabled: shortcut !== "", shortcut: shortcut || defaults.shortcut };
  try {
    savePreferences(file, migrated);
  } catch {
    // Keep honoring the legacy preference even on a read-only volume.
  }
  return migrated;
}

export class DesktopPointSettings {
  readonly #options: SettingsOptions;
  readonly #listeners = new Set<(state: DesktopPointState) => void>();
  #preferences: Preferences;
  #active: DesktopPointShortcut = "";

  constructor(options: SettingsOptions) {
    this.#options = options;
    this.#preferences = options.available
      ? loadPreferences(options.filePath)
      : { enabled: false, shortcut: "Alt+Space" };
    this.#register();
    options.signal.addEventListener("abort", () => this.#release(), { once: true });
  }

  state(): DesktopPointState {
    const { enabled, shortcut } = this.#preferences;
    return {
      available: this.#options.available,
      enabled,
      shortcut,
      activeShortcut: this.#active,
      conflict: enabled && shortcut !== "" && this.#active !== shortcut,
    };
  }

  subscribe(listener: (state: DesktopPointState) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  pick() {
    if (this.#preferences.enabled) this.#options.pick();
  }

  setEnabled(enabled: boolean) {
    return this.#update({ ...this.#preferences, enabled });
  }

  setShortcut(shortcut: DesktopPointShortcut) {
    return this.#update({ ...this.#preferences, shortcut });
  }

  #update(preferences: Preferences) {
    if (!this.#options.available || this.#options.signal.aborted) return this.state();
    const disabling = this.#preferences.enabled && !preferences.enabled;
    savePreferences(this.#options.filePath, preferences);
    this.#preferences = preferences;
    this.#register();
    if (disabling) this.#options.clear();
    const state = this.state();
    for (const listener of this.#listeners) listener(state);
    return state;
  }

  #release() {
    if (this.#active) this.#options.shortcutRegistrar.unregister(this.#active);
    this.#active = "";
  }

  #register() {
    const { enabled, shortcut } = this.#preferences;
    if (!enabled || !shortcut || this.#options.signal.aborted) return this.#release();
    if (shortcut === this.#active) return;
    // Retain the last working shortcut until the replacement is registered.
    if (!this.#options.shortcutRegistrar.register(shortcut, this.#options.pick)) return;
    this.#release();
    this.#active = shortcut;
  }
}

function checkedShortcut(state: DesktopPointState) {
  return state.enabled ? state.shortcut : "";
}

export function syncPointMenu(menu: Menu | null, state: DesktopPointState) {
  const pick = menu?.getMenuItemById("point-pick");
  if (pick) pick.enabled = state.enabled;
  const radio = menu?.getMenuItemById("point-" + checkedShortcut(state));
  if (radio) radio.checked = true;
}

export function pointMenu(settings: DesktopPointSettings): MenuItemConstructorOptions[] {
  const state = settings.state();
  if (!state.available) return [];
  return [
    {
      id: "point-pick",
      label: "Point and Ask…",
      enabled: state.enabled,
      click: () => settings.pick(),
    },
    {
      label: "Point Shortcut",
      submenu: shortcuts.map(([key, label]) => ({
        label,
        id: "point-" + key,
        type: "radio",
        checked: key === checkedShortcut(state),
        click(item) {
          try {
            let next = settings.state();
            if (!next.enabled && !key) return;
            if (next.enabled || next.shortcut !== key) next = settings.setShortcut(key);
            if (key && !next.enabled) next = settings.setEnabled(true);
            if (next.conflict)
              void dialog.showMessageBox({
                message: "This shortcut is already in use. Choose another shortcut.",
              });
          } catch {
            syncPointMenu(item.menu, settings.state());
            void dialog.showMessageBox({ message: "Couldn’t save the Point shortcut. Try again." });
          }
        },
      })),
    },
  ];
}
