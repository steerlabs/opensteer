import type { DeviceCapabilityReason, MachineSummary } from "@opensteer/protocol";
export function machineSelfRunnerId(machine: Pick<MachineSummary, "selfRunnerId">) {
  return machine.selfRunnerId ?? null;
}

export function deviceDriverKey(machine: MachineSummary): string | null {
  const driver =
    machine.phoneDisplay?.driver ?? machine.drivers?.find(({ role }) => role === "self");
  if (!driver && !machine.phoneDisplay) return null;
  return JSON.stringify([
    machine.id,
    driver?.runnerId ?? null,
    driver?.generation ?? null,
    driver?.attached ?? false,
  ]);
}

export function deviceReasonLabel(reason: DeviceCapabilityReason | null): string {
  switch (reason?.kind) {
    case undefined:
      return "Ready";
    case "not-connected":
      return "Not connected";
    case "driver-offline":
      return "Its Mac is offline";
    case "driver-asleep":
      return "Asleep";
    case "driver-stopped":
      return "Stopped on its Mac";
    case "connecting":
    case "unreported":
      return "Connecting…";
    case "locked":
      return "Locked";
    case "protected":
      return "Protected";
    case "paused":
      return "Paused";
    case "access-off":
      return "Apps off";
    case "approval-required":
      return "Access needed";
    case "driver-update-required":
      return "Update Opensteer on its Mac";
    case "setup-required":
    case "trust-required":
    case "developer-mode-required":
    case "permission-required":
      return "Needs setup";
    case "unsupported":
      return "Not available";
    case "helper-unavailable":
    case "runtime-failed":
      return "Unavailable";
  }
}
