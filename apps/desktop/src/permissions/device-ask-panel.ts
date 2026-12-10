import type {
  BrowserWindow,
  BrowserWindowConstructorOptions,
  Screen,
  WebPreferences,
} from "electron";
import type { DeploymentId, DeviceNeed, DevicePermissionKey, RequestId } from "@opensteer/core";
import { configureDesktopWindowNavigation } from "../app/electron-window.js";
import { DesktopAppOriginPolicy } from "../app/navigation-policy.js";

const deviceAskPanelUrl = "app://opensteer/device-ask";
const panelWidth = 480;
const panelHeight = 360;
const panelBottomMargin = 32;

const macSettingsPaneUrls: Readonly<Partial<Record<DevicePermissionKey, string>>> = {
  accessibility:
    "x-apple.systempreferences:com.apple.settings.PrivacySecurity.extension?Privacy_Accessibility",
  "screen-recording":
    "x-apple.systempreferences:com.apple.settings.PrivacySecurity.extension?Privacy_ScreenCapture",
  "full-disk-access":
    "x-apple.systempreferences:com.apple.settings.PrivacySecurity.extension?Privacy_AllFiles",
  automation:
    "x-apple.systempreferences:com.apple.settings.PrivacySecurity.extension?Privacy_Automation",
};

export interface ActiveDeviceAsk {
  readonly deploymentId?: DeploymentId;
  readonly requestId: RequestId;
  readonly homeName: string;
  readonly title: string;
  readonly detail?: string;
  readonly needs: readonly DeviceNeed[];
}

export interface DeviceAskPanelOptions {
  readonly appName: string;
  readonly openExternal: (url: string, options: { readonly activate: boolean }) => Promise<void>;
  readonly platform?: NodeJS.Platform;
  readonly screen: Pick<Screen, "getPrimaryDisplay">;
  readonly webPreferences: WebPreferences;
  readonly windowFactory: (options: BrowserWindowConstructorOptions) => BrowserWindow;
  readonly onAsksChanged?: (asks: readonly ActiveDeviceAsk[]) => void;
}

/**
 * Unified floating macOS guide panel driven by `host.device.ask` / `host.device.ask.clear`
 * (and openable locally for the optional post-Add permissions offer). Tracks every active
 * ask by `requestId` and closes automatically once all asks are settled or cleared.
 */
export class DeviceAskPanel {
  readonly #options: DeviceAskPanelOptions;
  readonly #asks = new Map<RequestId, ActiveDeviceAsk>();
  readonly #listeners = new Set<(asks: readonly ActiveDeviceAsk[]) => void>();
  #window: BrowserWindow | null = null;

  constructor(options: DeviceAskPanelOptions) {
    this.#options = options;
  }

  activeAsks(): readonly ActiveDeviceAsk[] {
    return [...this.#asks.values()];
  }

  subscribe(listener: (asks: readonly ActiveDeviceAsk[]) => void): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  #notifyChanged(): void {
    const asks = this.activeAsks();
    this.#options.onAsksChanged?.(asks);
    for (const listener of this.#listeners) listener(asks);
  }

  async show(ask: ActiveDeviceAsk): Promise<{ readonly opened: true }> {
    this.#asks.set(ask.requestId, ask);
    this.#notifyChanged();
    if (this.#window && !this.#window.isDestroyed()) {
      this.#window.showInactive();
      return { opened: true };
    }
    const workArea = this.#options.screen.getPrimaryDisplay().workArea;
    const platform = this.#options.platform ?? process.platform;
    const window = this.#options.windowFactory({
      alwaysOnTop: true,
      frame: false,
      fullscreenable: false,
      hasShadow: false,
      height: panelHeight,
      hiddenInMissionControl: true,
      maximizable: false,
      minimizable: false,
      resizable: false,
      show: false,
      skipTaskbar: true,
      title: `${this.#options.appName} — Waiting for your answer`,
      transparent: true,
      ...(platform === "darwin" ? { type: "panel" } : {}),
      webPreferences: this.#options.webPreferences,
      width: panelWidth,
      x: workArea.x + Math.round((workArea.width - panelWidth) / 2),
      y: workArea.y + workArea.height - panelHeight - panelBottomMargin,
    });
    this.#window = window;
    configureDesktopWindowNavigation(window.webContents, new DesktopAppOriginPolicy());
    window.setAlwaysOnTop(true, "floating");
    window.once("closed", () => {
      if (this.#window === window) this.#window = null;
    });
    const params = new URLSearchParams({
      app: this.#options.appName,
      requestId: ask.requestId,
    });
    try {
      await window.loadURL(`${deviceAskPanelUrl}?${params.toString()}`);
      if (!window.isDestroyed()) window.showInactive();
    } catch (error) {
      if (this.#window === window) this.#window = null;
      if (!window.isDestroyed()) window.destroy();
      throw new Error("The Opensteer device guide panel could not load.", { cause: error });
    }
    return { opened: true };
  }

  clear(requestId: RequestId): void {
    if (!this.#asks.delete(requestId)) return;
    this.#notifyChanged();
    if (this.#asks.size === 0) this.close();
  }

  clearForDeployment(deploymentId: DeploymentId): void {
    let removed = false;
    for (const [requestId, ask] of this.#asks) {
      if (ask.deploymentId === deploymentId) {
        this.#asks.delete(requestId);
        removed = true;
      }
    }
    if (!removed) return;
    this.#notifyChanged();
    if (this.#asks.size === 0) this.close();
  }

  clearAll(): void {
    if (this.#asks.size === 0) {
      this.close();
      return;
    }
    this.#asks.clear();
    this.#notifyChanged();
    this.close();
  }

  async openSystemSettings(permission: DevicePermissionKey): Promise<boolean> {
    const url = macSettingsPaneUrls[permission];
    if (!url) return false;
    await this.#options.openExternal(url, { activate: true });
    return true;
  }

  close(): void {
    const window = this.#window;
    this.#window = null;
    if (window && !window.isDestroyed()) window.destroy();
  }
}
