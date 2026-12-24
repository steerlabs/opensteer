import { RunnerIdSchema } from "@opensteer/core";
import {
  deviceAccess,
  deviceAllowed,
  isDevicePolicyCapability,
  type DevicePolicyCapability,
  type MachineSummary,
  type DeviceCapabilities,
  type DeviceCapabilityReason,
  type DeviceDriverView,
  type PhoneDisplayView,
} from "@opensteer/protocol";

const projections = new WeakMap<MachineSummary, MachineSummary>();

export function mockDeviceMachine(machine: MachineSummary): MachineSummary {
  if (machine.capabilities !== undefined || machine.status === "pending") return machine;
  const cached = projections.get(machine);
  if (cached) return cached;
  const parsed = RunnerIdSchema.safeParse(machine.id);
  const runnerId =
    machine.selfRunnerId === undefined
      ? parsed.success
        ? parsed.data
        : null
      : machine.selfRunnerId;
  const home =
    machine.kind === "home" ||
    (machine.kind === undefined &&
      machine.ownership === "deployment" &&
      machine.allowedModules?.includes("agents"));
  const phone =
    (machine.kind === "agent-phone" ||
      (machine.kind === undefined &&
        machine.apps?.some(({ definitionId }) => definitionId === "android-phone"))) &&
    Boolean(machine.allowedModules?.includes("integrations") || machine.modules?.integrations);
  const kind = machine.kind ?? (home ? "home" : phone ? "agent-phone" : "unknown");
  const access = machine.access
    ? deviceAccess(machine.access.policy)
    : { use: true, browser: true, apps: true, files: true, commands: true, agents: true };
  const allowed = machine.access
    ? deviceAllowed(machine.access.policy)
    : { use: true, browser: true, apps: true, files: true, commands: true, agents: true };
  const shell = Boolean(
    home || (machine.allowedModules?.includes("shell") && machine.device?.form !== "phone"),
  );
  const capabilities = mockDeviceCapabilities({
    online: machine.status === "online",
    home: Boolean(home),
    allowed,
    access,
    reported: [
      ...(home ||
      machine.allowedModules?.includes("browser") ||
      machine.modules?.browser !== undefined
        ? (["browser"] as const)
        : []),
      ...(machine.modules?.integrations ? (["apps"] as const) : []),
      ...(shell ? (["files", "commands"] as const) : []),
      ...(home ||
      ((machine.allowedModules?.includes("agents") || machine.modules?.agents !== undefined) &&
        machine.device?.form !== "phone")
        ? (["agents"] as const)
        : []),
    ],
    phone: Boolean(phone),
  });
  const driver: DeviceDriverView | null = runnerId
    ? {
        // A phone here is only its screen, whose driver is never the phone's own app.
        role: phone ? "screen" : "self",
        runnerId,
        runnerName: machine.name,
        generation: 1,
        attached: true,
      }
    : null;
  const report = machine.computerUse;
  const reason: DeviceCapabilityReason | null =
    machine.status === "needs-update" ||
    machine.status === "updating" ||
    machine.status === "update-pending"
      ? { kind: "driver-update-required" }
      : machine.status !== "online"
        ? { kind: "driver-offline" }
        : !access.apps
          ? { kind: "access-off" }
          : !report
            ? { kind: "unreported" }
            : report.state === "permission-required"
              ? { kind: "permission-required" }
              : report.state !== "ready"
                ? { kind: "paused" }
                : null;
  const availability = { state: reason ? ("unavailable" as const) : ("ready" as const), reason };
  const phoneDisplay: PhoneDisplayView | null = phone
    ? {
        definitionId: "android-phone",
        driver,
        control: availability,
        view: report?.displayStreamSupported
          ? availability
          : { state: "unsupported", reason: { kind: "unsupported" } },
        input: availability,
        navigationButtons: [
          { id: "back", label: "Back" },
          { id: "home", label: "Home" },
          { id: "recents", label: "Recents" },
        ],
        actions: [
          "tap",
          "longPress",
          "swipe",
          "drag",
          "type",
          "clear",
          "navigate",
          "launch",
          "scroll",
          "wake",
          "wait",
        ],
        wake: true,
        lock: true,
        setup: { location: "android-usb" },
      }
    : null;
  const projected = {
    ...machine,
    kind,
    selfRunnerId: runnerId,
    drivers: driver ? [driver] : [],
    capabilities,
    phoneDisplay,
  };
  projections.set(machine, projected);
  return projected;
}

const mockNames: Record<DevicePolicyCapability, string> = {
  browser: "Browser",
  apps: "Screen & apps",
  files: "Files",
  commands: "Run commands",
  agents: "Run tasks",
};

/** The list a Home reports for a device, as the mock projects it. */
export function mockDeviceCapabilities(input: {
  readonly online: boolean;
  readonly home: boolean;
  readonly phone: boolean;
  readonly allowed: Record<DevicePolicyCapability, boolean>;
  readonly access: Record<DevicePolicyCapability, boolean>;
  readonly reported: readonly DevicePolicyCapability[];
}): DeviceCapabilities {
  return input.reported.map((id) => {
    const fixed = input.home && id !== "apps";
    const allowed = fixed || input.allowed[id];
    const usable = fixed || input.access[id];
    return {
      id,
      name: input.phone && id === "apps" ? "Screen" : mockNames[id],
      allowed,
      revocable: allowed && !fixed,
      ...(input.home && (id === "files" || id === "commands") ? { protected: true } : {}),
      ...(!usable
        ? { state: "disabled" as const, reason: { kind: "access-off" as const } }
        : input.online
          ? { state: "ready" as const, reason: null }
          : { state: "unavailable" as const, reason: { kind: "driver-offline" as const } }),
    };
  });
}

/** The list with one entry's fields replaced, where the device reports it. */
export function withMockCapability(
  capabilities: DeviceCapabilities | undefined,
  id: string,
  patch: Partial<DeviceCapabilities[number]>,
): DeviceCapabilities {
  return (capabilities ?? []).map((entry) => (entry.id === id ? { ...entry, ...patch } : entry));
}

/** The list after a policy change: each policy capability's entry follows the new policy. */
export function refreshMockPolicyCapabilities(
  machine: MachineSummary,
  policy: Parameters<typeof deviceAccess>[0],
): DeviceCapabilities | undefined {
  if (!machine.capabilities) return undefined;
  const home = machine.kind === "home";
  const allowed = deviceAllowed(policy);
  const access = deviceAccess(policy);
  return machine.capabilities.map((entry) => {
    if (!isDevicePolicyCapability(entry.id)) return entry;
    const [next] = mockDeviceCapabilities({
      online: machine.status === "online",
      home,
      phone: Boolean(machine.phoneDisplay),
      allowed,
      access,
      reported: [entry.id],
    });
    // A phone screen's own availability stands while it is usable.
    return next!.state === "disabled" || entry.reason?.kind === "access-off"
      ? { ...entry, ...next!, name: entry.name }
      : { ...entry, allowed: next!.allowed, revocable: next!.revocable };
  });
}
