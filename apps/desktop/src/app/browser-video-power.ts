import type { ElectronAppWindow } from "./electron-window.js";
import type { DesktopAppOriginPolicy } from "./navigation-policy.js";
import type { PowerSaveBlockerLike } from "./power-keep-awake.js";

/** One display assertion per playing frame. A renderer can disappear without sending off. */
export class BrowserVideoPower {
  readonly #windows = new Map<number, { window: ElectronAppWindow; holds: Map<string, number> }>();
  readonly #power: Pick<PowerSaveBlockerLike, "start" | "stop">;
  readonly #policy: DesktopAppOriginPolicy;

  constructor(power: Pick<PowerSaveBlockerLike, "start" | "stop">, policy: DesktopAppOriginPolicy) {
    this.#power = power;
    this.#policy = policy;
  }

  attach(window: ElectronAppWindow) {
    const contents = window.webContents;
    const windowId = contents.id;
    const holds = new Map<string, number>();
    this.#windows.set(windowId, { window, holds });
    const release = () => {
      for (const token of holds.values()) this.#power.stop(token);
      holds.clear();
    };
    const leave = () => {
      release();
      this.#policy.clearBrowserOrigins(windowId);
    };
    const close = () => {
      leave();
      this.#windows.delete(windowId);
    };
    window.on("hide", release);
    window.on("minimize", release);
    window.once("closed", close);
    contents.on("did-start-navigation", (event) => {
      if (event.isMainFrame && !event.isSameDocument) leave();
    });
    contents.on("render-process-gone", leave);
    contents.once("destroyed", close);
  }

  setOrigin(windowId: number, id: string, origin: string | null) {
    this.#policy.setBrowserOrigin(windowId, id, origin);
    this.set(windowId, id, false);
  }

  set(windowId: number, id: string, on: boolean) {
    const entry = this.#windows.get(windowId);
    if (!entry) return;
    const { holds, window } = entry;
    const token = holds.get(id);
    if (!on) {
      if (token !== undefined) this.#power.stop(token);
      holds.delete(id);
    } else if (
      token === undefined &&
      this.#policy.hasBrowserFrame(windowId, id) &&
      !window.isDestroyed() &&
      window.isVisible() &&
      !window.isMinimized()
    ) {
      holds.set(id, this.#power.start("prevent-display-sleep"));
    }
  }
}
