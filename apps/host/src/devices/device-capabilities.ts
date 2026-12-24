import {
  deviceAccess,
  deviceAllowed,
  type DeviceAvailability,
  type DeviceCapability,
  type DeviceCapabilityReason,
  type DevicePolicyCapability,
  type MachineAccessPolicy,
} from "@opensteer/protocol";

/** Display names by capability id; an id without one shows as it is. */
const capabilityNames: Readonly<Record<string, string>> = {
  browser: "Browser",
  apps: "Screen & apps",
  files: "Files",
  commands: "Run commands",
  agents: "Run tasks",
};

export function deviceCapabilityName(id: string): string {
  return capabilityNames[id] ?? id;
}

export interface DeviceCapabilitiesInput {
  /** The main computer: always in use; Files and Run commands held only with full access. */
  readonly main: boolean;
  /** A phone whose screen agents may control; its Screen entry is the phone display's. */
  readonly phoneDisplay: {
    readonly control: DeviceAvailability;
    readonly access: "read" | "read-write" | null;
  } | null;
  readonly policy: MachineAccessPolicy;
  /** The modules the device's own Runner advertises, with their readiness. */
  readonly modules: Readonly<
    Partial<Record<"agents" | "browser" | "integrations" | "shell", { readonly ready: boolean }>>
  >;
  /** What the device is now: offline, asleep or stopped stands for every capability. */
  readonly unavailable: DeviceCapabilityReason["kind"] | null;
  /**
   * An iPhone's screen, which a Mac drives over a cable: the Mac it goes through now, or, when
   * none does, the Mac to plug it into (null when the main computer is not a Mac).
   */
  readonly iphoneScreen?:
    | { readonly through: string; readonly transport: "usb" | "wifi" | null }
    | { readonly into: string | null }
    | null;
}

/** What an iPhone's Screen entry says about the Mac it goes through. */
export function iphoneScreenDetail(route: NonNullable<DeviceCapabilitiesInput["iphoneScreen"]>) {
  return "through" in route
    ? `Through ${route.through}, ${route.transport === "wifi" ? "on Wi‑Fi" : "with a cable"}`
    : `Not yet: plug this iPhone into ${route.into ?? "a Mac with Opensteer"}`;
}

/**
 * What a device reports, as a list: one entry per capability, in a stable order, and nothing for
 * what it does not report. `allowed` is what the person allowed; the availability says whether an agent can use it now, the master switch included.
 */
export function deviceCapabilities(input: DeviceCapabilitiesInput): DeviceCapability[] {
  const allowed = deviceAllowed(input.policy);
  const usable = deviceAccess(input.policy);
  const useOn = input.main || usable.use;
  const off = { state: "disabled", reason: { kind: "access-off" } } as const;
  const availability = (ready: boolean): DeviceAvailability =>
    input.unavailable
      ? { state: "unavailable", reason: { kind: input.unavailable } }
      : ready
        ? { state: "ready", reason: null }
        : { state: "unavailable", reason: { kind: "unreported" } };
  const policyEntry = (
    id: DevicePolicyCapability,
    ready: boolean,
    options: {
      readonly fixed?: boolean;
      readonly protected?: boolean;
      readonly name?: string;
    } = {},
  ): DeviceCapability => {
    const isAllowed = options.fixed === true || allowed[id];
    const isUsable = options.fixed === true || (useOn && usable[id]);
    return {
      id,
      name: options.name ?? deviceCapabilityName(id),
      allowed: isAllowed,
      revocable: isAllowed && options.fixed !== true,
      ...(options.protected ? { protected: true } : {}),
      ...(isUsable ? availability(ready) : off),
    };
  };
  const entries: DeviceCapability[] = [];
  const { browser, integrations, shell, agents } = input.modules;
  if (browser) entries.push(policyEntry("browser", browser.ready, { fixed: input.main }));
  if (input.phoneDisplay) {
    const isAllowed = allowed.apps;
    entries.push({
      id: "apps",
      name: "Screen",
      allowed: isAllowed,
      revocable: isAllowed,
      ...(input.phoneDisplay.access ? { level: input.phoneDisplay.access } : {}),
      ...(input.iphoneScreen ? { detail: iphoneScreenDetail(input.iphoneScreen) } : {}),
      ...(useOn ? input.phoneDisplay.control : off),
    });
  } else if (integrations) {
    entries.push(policyEntry("apps", integrations.ready));
  }
  // An iPhone no Mac drives yet still has a Screen: where to plug it in.
  if (!input.phoneDisplay && input.iphoneScreen)
    entries.push({
      id: "iphone-screen",
      name: "Screen",
      allowed: false,
      revocable: false,
      detail: iphoneScreenDetail(input.iphoneScreen),
      state: "unavailable",
      reason: { kind: "setup-required" },
    });
  if (shell) {
    const fixed = input.main;
    entries.push(policyEntry("files", shell.ready, { fixed, protected: fixed }));
    entries.push(policyEntry("commands", shell.ready, { fixed, protected: fixed }));
  }
  if (agents) entries.push(policyEntry("agents", agents.ready, { fixed: input.main }));
  return entries;
}
