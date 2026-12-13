import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import {
  dialog,
  globalShortcut,
  screen,
  type BrowserWindow,
  type MenuItemConstructorOptions,
  type WebContents,
} from "electron";
import type { DeploymentId } from "@opensteer/core";
import type { DesktopPointSubscription } from "@opensteer/protocol/desktop";
import type { ComputerUseService } from "../computer-use/computer-use-service.js";
import { desktopBridgeChannels } from "../bridge/desktop-bridge-channels.js";
import { admittedDesktopUi } from "./app-protocol.js";
import { desktopPanelOptions } from "./auxiliary-window.js";

type Receiver = DesktopPointSubscription & { sender: WebContents; frame: Electron.WebFrameMain };
interface Options {
  computer: Pick<ComputerUseService, "permissions" | "requestPermissions" | "pickPoint">;
  home: () => DeploymentId | null;
  admits: (origin: string) => boolean;
  locked: () => boolean;
  prepare: () => Promise<void>;
  show: () => void;
  workspaceFocused: () => boolean;
  openSettings: () => Promise<void>;
}

export function pointBounds(area: Electron.Rectangle, at: Electron.Point): Electron.Rectangle {
  const width = Math.min(460, area.width);
  const height = Math.min(300, area.height);
  return {
    width,
    height,
    x: Math.max(area.x, Math.min(at.x + 12, area.x + area.width - width)),
    y: Math.max(
      area.y,
      at.y + height + 12 <= area.y + area.height ? at.y + 12 : at.y - height - 12,
    ),
  };
}

// The subscription belongs to one document and one login. No renderer-facing
// method can initiate capture. A new login cannot collect a previous pick.
export class DesktopPoint {
  #receiver: Receiver | null = null;
  #opening: { name: string; receiver: Receiver; expires: number } | null = null;
  #ready: (() => void) | null = null;
  #panel: BrowserWindow | null = null;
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
      sender === this.#receiver.sender
    ) {
      if (input.action === "release") {
        this.clear();
        this.#receiver = null;
      } else if (this.#current(this.#receiver)) this.options.show();
    }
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
      this.#panel = window;
      window.once("closed", () => {
        if (this.#panel === window) this.#panel = null;
      });
      window.show();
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
        alwaysOnTop: true,
        focusable: true,
        resizable: false,
        maximizable: false,
        minimizable: false,
        title: "Point and ask",
        backgroundColor: "#202020",
      },
    };
  }

  async pick() {
    if (this.#busy || this.options.locked()) return;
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
      if ((await this.options.computer.permissions()).screenRecording !== "granted") {
        if (!current()) return;
        const { response } = await dialog.showMessageBox({
          message: "Allow Screen Recording to select an area",
          detail:
            "Opensteer Computer Use freezes the screen on this Mac. Only the area you choose goes to the composer.",
          buttons: ["Continue", "Cancel"],
          cancelId: 1,
        });
        if (response !== 0 || !current()) return;
        if (
          (await this.options.computer.requestPermissions("screen-recording")).screenRecording !==
          "granted"
        ) {
          await this.options.openSettings();
          return;
        }
      }
      if (!current()) return;
      this.#panel?.hide();
      const crop = await this.options.computer.pickPoint();
      if (!crop || !current()) return;
      if (authority.kind === "home") {
        const { response } = await dialog.showMessageBox({
          message: "Share this selection with your custom interface?",
          detail: "This interface can read the selected image as soon as you share it.",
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
      if (delivered) this.#panel?.show();
      else if (this.#panel && !this.#panel.isVisible()) this.#panel.showInactive();
    }
  }
}

const shortcuts = [
  ["Alt+Space", "⌥ Space"],
  ["Control+Alt+P", "⌃ ⌥ P"],
  ["", "Off"],
] as const;

export function pointMenu(
  point: DesktopPoint,
  path: string,
  signal: AbortSignal,
): MenuItemConstructorOptions[] {
  let chosen = "";
  const release = () => {
    if (chosen) globalShortcut.unregister(chosen);
    chosen = "";
  };
  const pick = () => void point.pick();
  const select = (key: string) => {
    if (chosen === key) return true;
    if (key && !globalShortcut.register(key, pick)) return false;
    release();
    chosen = key;
    return true;
  };
  let preferred = "Alt+Space";
  try {
    const saved = readFileSync(path, "utf8");
    if (shortcuts.some(([key]) => key === saved)) preferred = saved;
  } catch {
    /* First launch. */
  }
  select(preferred);
  signal.addEventListener("abort", release, { once: true });
  return [
    { label: "Point and Ask…", click: pick },
    {
      label: "Point Shortcut",
      submenu: shortcuts.map(([key, label]) => ({
        label,
        id: "point-" + key,
        type: "radio",
        checked: key === chosen,
        click(item) {
          if (!select(key)) {
            const previous = item.menu.getMenuItemById("point-" + chosen);
            if (previous) previous.checked = true;
            void dialog.showMessageBox({
              message: "This shortcut is already in use. Choose another shortcut.",
            });
            return;
          }
          try {
            writeFileSync(path, chosen, { mode: 0o600 });
          } catch {
            void dialog.showMessageBox({
              message: "This shortcut will reset when Opensteer restarts.",
            });
          }
        },
      })),
    },
  ];
}
