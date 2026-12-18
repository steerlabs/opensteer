import { builtinPluginUpdate, isPhoneDisplayDefinitionId } from "@opensteer/core";
import {
  deviceAccess,
  deviceAllowed,
  type DeviceAvailability,
  type DeviceCapability,
  type DeviceCapabilityReason,
  type DevicePolicyCapability,
  type MachineAccessPolicy,
  type MachineAppStatus,
} from "@opensteer/protocol";

/**
 * Display names by capability id. A device can report a capability this catalog has never heard
 * of: it still shows, by the name it reported or its id.
 */
const capabilityNames: Readonly<Record<string, string>> = {
  browser: "Browser",
  apps: "Screen & apps",
  files: "Files",
  commands: "Run commands",
  agents: "Run tasks",
  "apple-calendar": "Calendar",
  "apple-contacts": "Contacts",
  "apple-reminders": "Reminders",
  "apple-messages": "Messages",
  "iphone-photos": "Photos",
  "iphone-location": "Location",
};

export function deviceCapabilityName(id: string, reported?: string | null): string {
  return capabilityNames[id] ?? reported ?? id;
}

/** The way iOS shares an app when it shares less than all of it. */
const partialAccessWords: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  limited: {
    "iphone-photos": "Limited: only selected photos",
    "apple-contacts": "Limited: only selected contacts",
  },
  "write-only": { "apple-calendar": "Write-only" },
};

/** One app approval on the device: the row that allows that app, at its level. */
export interface DeviceAppApproval {
  readonly approvalId: string;
  readonly definitionId: string;
  readonly displayName: string;
  readonly access: "read" | "read-write";
}

export interface DeviceCapabilitiesInput {
  /** The main computer: always in use; Files and Run commands held only with full access. */
  readonly main: boolean;
  readonly builtinUpdate?: "ios" | "macos" | null;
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
  /** The apps the device reported, in its order. */
  readonly apps: readonly MachineAppStatus[];
  readonly approvals: readonly DeviceAppApproval[];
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
 * what it does not report. `allowed` is what the person allowed (the stored policy or an app's
 * approval); the availability says whether an agent can use it now, the master switch included.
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
    // A phone's own integrations are its apps' gate, not screen control.
    entries.push(
      policyEntry(
        "apps",
        integrations.ready,
        input.apps.length > 0 && !input.main && isDataAppsOnly(input) ? { name: "Apps" } : {},
      ),
    );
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
  // Built-in plugins follow the device and their own approval, independently of screen control.
  for (const app of input.apps) {
    if (app.definitionId === "macos-app" || isPhoneDisplayDefinitionId(app.definitionId)) continue;
    if (entries.some(({ id }) => id === app.definitionId)) continue;
    const approval = input.approvals.find(({ definitionId }) => definitionId === app.definitionId);
    const ready = app.operations.some(({ state }) => state === "ready");
    const permission = app.operations.some(({ state }) => state === "permission-required");
    const partial = app.operations.find(({ access }) => access !== undefined)?.access;
    const detail = partial ? partialAccessWords[partial]?.[app.definitionId] : undefined;
    entries.push({
      id: app.definitionId,
      name: deviceCapabilityName(app.definitionId, approval?.displayName),
      allowed: approval !== undefined,
      revocable: approval !== undefined,
      ...(approval ? { level: approval.access, approvalId: approval.approvalId } : {}),
      ...(detail ? { detail } : partial === "write-only" ? { detail: "Write-only" } : {}),
      ...(input.builtinUpdate && Object.hasOwn(capabilityNames, app.definitionId)
        ? {
            state: "unavailable" as const,
            reason: { kind: "driver-update-required" as const },
            detail: builtinPluginUpdate(input.builtinUpdate),
          }
        : !useOn
          ? off
          : input.unavailable
            ? availability(false)
            : ready
              ? availability(true)
              : {
                  state: "unavailable" as const,
                  reason: { kind: permission ? "permission-required" : "unreported" } as const,
                }),
    });
  }
  return entries;
}

/** A device whose integrations offer only its own data apps (an iPhone without screen control). */
function isDataAppsOnly(input: DeviceCapabilitiesInput): boolean {
  return (
    input.apps.every(
      ({ definitionId }) =>
        definitionId !== "macos-app" && !isPhoneDisplayDefinitionId(definitionId),
    ) && !input.modules.shell
  );
}
