import type { DevicePermissionsMap, DevicePermissionState, MacPermission } from "@opensteer/core";
import {
  computerUseDataGrantPermission,
  type ComputerUseDataGrant,
  type ComputerUseDataGrants,
  type ComputerUsePermissionPane,
  type ComputerUsePermissions,
} from "@opensteer/protocol";
import type { DesktopDevicePermissions } from "@opensteer/protocol/desktop";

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
  /** Opensteer Apple Data, which holds the apps' own grants. */
  readonly appleData: {
    readonly read: () => Promise<ComputerUseDataGrants>;
    readonly ask: () => Promise<ComputerUseDataGrants>;
    readonly request: (grant: ComputerUseDataGrant) => Promise<ComputerUseDataGrants>;
  };
  /** Opensteer's own Full Disk Access, for files and commands. */
  readonly fullDiskAccess: () => Promise<boolean>;
  /** A permission changed: every Runner here reads them again. */
  readonly announce: () => void;
  readonly platform: NodeJS.Platform;
}

type Holder = "computer-use" | "apple-data" | "opensteer";

const holders: Readonly<Record<MacPermission, Holder>> = {
  accessibility: "computer-use",
  automation: "apple-data",
  calendars: "apple-data",
  contacts: "apple-data",
  "full-disk-access": "opensteer",
  messages: "apple-data",
  reminders: "apple-data",
  "screen-recording": "computer-use",
};

const dataGrants = Object.fromEntries(
  Object.entries(computerUseDataGrantPermission).map(([grant, permission]) => [permission, grant]),
) as Readonly<Partial<Record<MacPermission, ComputerUseDataGrant>>>;

/**
 * What this computer's system lets agents do: the one place in the app that reads it or asks for
 * it, whichever of Opensteer's three apps a permission belongs to.
 *
 * Reading never prompts, never installs anything and never waits behind a holder that is slow:
 * each one's last answer stays until it gives another.
 */
export class DevicePermissions {
  readonly #options: DevicePermissionsOptions;
  readonly #listeners = new Set<(state: DesktopDevicePermissions) => void>();
  #permissions: DevicePermissionsMap = {};
  #computerUseOff: string | null = null;
  #reading: Promise<DesktopDevicePermissions> | null = null;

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

  /** The person may have been in their settings: whoever shows or uses a permission reads again. */
  refresh(): void {
    this.#options.announce();
    if (this.#listeners.size > 0) void this.read();
  }

  /** One permission, from the app that holds it, started if need be. Rejects when it can't say. */
  async state(permission: MacPermission): Promise<DevicePermissionState> {
    const { appleData, computerUse, fullDiskAccess } = this.#options;
    switch (holders[permission]) {
      case "computer-use":
        this.#learn(fromComputerUse(await computerUse.ask()));
        break;
      case "apple-data":
        this.#learn(fromAppleData(await appleData.ask()));
        break;
      case "opensteer":
        this.#learn(fromFullDiskAccess(await fullDiskAccess()));
        break;
    }
    return this.#permissions[permission] ?? "unknown";
  }

  /**
   * Asks the system for one permission, as its own question where it has one. Contacts and the
   * like settle once the person answers; Screen Recording and Accessibility at once, leaving the
   * app listed in System Settings. Full Disk Access has no question; before macOS 27.3, looking is
   * what lists the app there.
   */
  async request(permission: MacPermission): Promise<DevicePermissionState> {
    const { appleData, computerUse } = this.#options;
    if (permission === "accessibility" || permission === "screen-recording") {
      this.#learn(fromComputerUse(await computerUse.request(permission)));
      return this.#permissions[permission] ?? "unknown";
    }
    const grant = dataGrants[permission];
    if (!grant) return await this.state(permission);
    this.#learn(fromAppleData(await appleData.request(grant)));
    return this.#permissions[permission] ?? "unknown";
  }

  async #readAll(): Promise<DesktopDevicePermissions> {
    const { appleData, computerUse, fullDiskAccess, platform } = this.#options;
    this.#computerUseOff = await computerUse.off().catch(() => this.#computerUseOff);
    // Each is learned as it answers: held for a slower one, it could undo what changed meanwhile.
    await Promise.allSettled([
      computerUse.read().then((read) => this.#learn(fromComputerUse(read))),
      ...(platform === "darwin"
        ? [
            appleData.read().then((read) => this.#learn(fromAppleData(read))),
            fullDiskAccess().then((read) => this.#learn(fromFullDiskAccess(read))),
          ]
        : []),
    ]);
    return this.#state();
  }

  #state(): DesktopDevicePermissions {
    return {
      permissions: { ...this.#permissions },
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

function fromAppleData(grants: ComputerUseDataGrants): DevicePermissionsMap {
  return Object.fromEntries(
    Object.entries(computerUseDataGrantPermission).map(([grant, permission]) => [
      permission,
      grants[grant as ComputerUseDataGrant],
    ]),
  );
}

function fromFullDiskAccess(granted: boolean): DevicePermissionsMap {
  return { "full-disk-access": granted ? "granted" : "denied" };
}
