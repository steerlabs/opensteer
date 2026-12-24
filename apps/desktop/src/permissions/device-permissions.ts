import type {
  DevicePermissionsMap,
  DevicePermissionState,
  MacPermission,
  MacPluginPermission,
} from "@opensteer/core";
import type {
  ComputerUsePermissionPane,
  ComputerUsePermissions,
  PluginAppsState,
} from "@opensteer/protocol";
import type { DesktopDevicePermissions } from "@opensteer/protocol/desktop";
import type { PluginApps } from "../plugin-apps/plugin-apps.js";

export interface DevicePermissionsOptions {
  /** macOS 27.3 and later; see `macAsksHowMuch`. */
  readonly asksHowMuch: boolean;
  /** Opensteer Computer Use, which holds Screen Recording and Accessibility. */
  readonly computerUse: {
    /** As last told, or read from a helper already there; nothing is installed to find out. */
    readonly read: () => Promise<ComputerUsePermissions>;
    /** From the helper itself, installed and started if need be. */
    readonly ask: () => Promise<ComputerUsePermissions>;
    readonly request: (pane: ComputerUsePermissionPane) => Promise<ComputerUsePermissions>;
    /** Why it can't be turned on here at all, or null. */
    readonly off: () => Promise<string | null>;
  };
  /** The plugins that are Mac apps, each with permissions of its own. */
  readonly pluginApps: Pick<PluginApps, "permissions" | "recheck" | "request" | "state">;
  /** Opensteer's own Full Disk Access, for files and commands. */
  readonly fullDiskAccess: () => Promise<boolean>;
  /** A permission changed: every Runner here reads them again. */
  readonly announce: () => void;
  readonly platform: NodeJS.Platform;
}

/** What a permission belongs to: Opensteer, or the plugin with this bundle identifier. */
export type PermissionHolder = string | null;

/**
 * What this computer's system lets agents do: the one place in the app that reads it or asks for
 * it, whichever app a permission belongs to.
 *
 * Reading never prompts, never installs anything and never waits behind a holder that is slow:
 * each one's last answer stays until it gives another.
 */
export class DevicePermissions {
  readonly #options: DevicePermissionsOptions;
  readonly #listeners = new Set<(state: DesktopDevicePermissions) => void>();
  #permissions: DevicePermissionsMap = {};
  #plugins: PluginAppsState | undefined;
  #computerUseOff: string | null = null;
  #reading: Promise<DesktopDevicePermissions> | null = null;
  /** System Settings was in front since the person was last here. */
  #settingsShown = false;

  constructor(options: DevicePermissionsOptions) {
    this.#options = options;
  }

  /** Everything, for a page that shows it. Reads already under way are joined. */
  read(): Promise<DesktopDevicePermissions> {
    this.#reading ??= this.#readAll().finally(() => {
      this.#reading = null;
    });
    return this.#reading;
  }

  subscribe(listener: (state: DesktopDevicePermissions) => void): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  /** System Settings came to the front: what each plugin's app said may not hold after it. */
  inSystemSettings(): void {
    this.#settingsShown = true;
  }

  /** The person is back, maybe from their settings: whoever shows or uses a permission reads again. */
  refresh(): void {
    if (this.#settingsShown) this.#options.pluginApps.recheck();
    this.#settingsShown = false;
    this.#options.announce();
    if (this.#listeners.size > 0) void this.read();
  }

  /** What macOS allows a plugin changed, as its app just said. */
  async pluginsChanged(): Promise<void> {
    this.#options.announce();
    this.#plugins = await this.#options.pluginApps.state();
    this.#tell();
  }

  /** One permission, from the app that holds it, started if need be. Rejects when it can't say. */
  async state(
    permission: MacPermission,
    holder: PermissionHolder = null,
  ): Promise<DevicePermissionState> {
    const { computerUse, fullDiskAccess, pluginApps } = this.#options;
    if (holder !== null)
      return (await pluginApps.permissions(holder))[permission as MacPluginPermission] ?? "unknown";
    if (permission === "full-disk-access") this.#learn(fromFullDiskAccess(await fullDiskAccess()));
    else this.#learn(fromComputerUse(await computerUse.ask()));
    return this.#permissions[permission] ?? "unknown";
  }

  /**
   * Asks the system for one permission, as its own question where it has one. Contacts and the
   * like settle once the person answers; Screen Recording and Accessibility at once, leaving the
   * app listed in System Settings. Full Disk Access has no question; before macOS 27.3, looking is
   * what lists the app there.
   */
  async request(
    permission: MacPermission,
    holder: PermissionHolder = null,
  ): Promise<DevicePermissionState> {
    const { computerUse, pluginApps } = this.#options;
    if (holder !== null) {
      const asked = permission as MacPluginPermission;
      return (await pluginApps.request(holder, asked))[asked] ?? "unknown";
    }
    if (permission !== "accessibility" && permission !== "screen-recording")
      return await this.state(permission);
    this.#learn(fromComputerUse(await computerUse.request(permission)));
    return this.#permissions[permission] ?? "unknown";
  }

  async #readAll(): Promise<DesktopDevicePermissions> {
    const { computerUse, fullDiskAccess, platform, pluginApps } = this.#options;
    this.#computerUseOff = await computerUse.off().catch(() => this.#computerUseOff);
    // Each is learned as it answers: held for a slower one, it could undo what changed meanwhile.
    await Promise.allSettled([
      computerUse.read().then((read) => this.#learn(fromComputerUse(read))),
      ...(platform === "darwin"
        ? [
            fullDiskAccess().then((read) => this.#learn(fromFullDiskAccess(read))),
            pluginApps.state({ fresh: true }).then((plugins) => {
              this.#plugins = plugins;
            }),
          ]
        : []),
    ]);
    return this.#state();
  }

  #state(): DesktopDevicePermissions {
    return {
      permissions: { ...this.#permissions },
      ...(this.#plugins
        ? {
            plugins: Object.fromEntries(
              Object.entries(this.#plugins).map(([plugin, { permissions }]) => [
                plugin,
                permissions,
              ]),
            ),
          }
        : {}),
      ...(this.#options.asksHowMuch ? { asksHowMuch: true } : {}),
      ...(this.#computerUseOff === null ? {} : { computerUseOff: this.#computerUseOff }),
    };
  }

  #learn(read: DevicePermissionsMap): void {
    const before = this.#permissions;
    const changed = Object.entries(read).filter(
      ([permission, state]) => before[permission as MacPermission] !== state,
    );
    if (changed.length === 0) return;
    this.#permissions = { ...before, ...read };
    // The first answer is news to the pages, not to the Runners, which read for themselves.
    if (changed.some(([permission]) => before[permission as MacPermission] !== undefined))
      this.#options.announce();
    this.#tell();
  }

  #tell(): void {
    const state = this.#state();
    for (const listener of this.#listeners) listener(state);
  }
}

function fromComputerUse(permissions: ComputerUsePermissions): DevicePermissionsMap {
  return {
    accessibility: permissions.accessibility,
    "screen-recording": permissions.screenRecording,
  };
}

function fromFullDiskAccess(granted: boolean): DevicePermissionsMap {
  return { "full-disk-access": granted ? "granted" : "denied" };
}
