import { machineSelfRunnerId, type BrowserHere, type HostSnapshot } from "@opensteer/client/host";
import { useMemo } from "react";
import { localDesktopRuntimeFor, useLocalDesktopRuntime } from "../../desktop/local-profiles.js";
import { useOptionalWorkspace } from "../workspace/workspace-context.js";

// The mock preview stands at a device by `?mock-here=<runner id>`, as a desktop would.
const previewHereId =
  import.meta.env.VITE_OPENSTEER_USE_MOCK === "true"
    ? new URLSearchParams(window.location.search).get("mock-here")
    : null;

/**
 * The device this window is on: on desktop, this Mac as its Runner names it.
 * A browser can't say which computer it is on, so it is at none of them.
 */
export function useHereId(): string | null {
  return useOptionalWorkspace()?.localMachine?.machineId ?? previewHereId;
}

/** This window's device in the Deployment's list, whether `hereId` is its Runner's id or its own. */
export function hereMachine(
  machines: HostSnapshot["machines"],
  hereId: string | null,
): HostSnapshot["machines"][number] | null {
  if (hereId === null) return null;
  return (
    machines.find((machine) => machine.id === hereId || machineSelfRunnerId(machine) === hereId) ??
    null
  );
}

/** Where this window browses from: its own Runner, and whether an admitted local browser runtime is live here. */
export function browserHere(
  machines: HostSnapshot["machines"],
  hereId: string | null,
  deploymentId: string | null = null,
): BrowserHere {
  const machine = hereMachine(machines, hereId);
  const runnerId = machine ? machineSelfRunnerId(machine) : null;
  const runtime = localDesktopRuntimeFor(deploymentId, runnerId);
  return runtime.available
    ? { runnerId, local: true, localProfileIds: runtime.profileIds }
    : { runnerId, local: false };
}

/** Reactive `BrowserHere` for an explicit `hereId` (for shells mounted above WorkspaceContext). */
export function useBrowserHereFor(
  machines: HostSnapshot["machines"],
  hereId: string | null,
  deploymentId: string | null = null,
): BrowserHere {
  const machine = hereMachine(machines, hereId);
  const runnerId = machine ? machineSelfRunnerId(machine) : null;
  const runtime = useLocalDesktopRuntime(deploymentId, runnerId);
  return useMemo(
    () =>
      runtime.available
        ? { runnerId, local: true, localProfileIds: runtime.profileIds }
        : { runnerId, local: false },
    [runnerId, runtime],
  );
}

/** The same, kept as one value while it says the same thing. */
export function useBrowserHere(
  machines: HostSnapshot["machines"],
  deploymentId: string | null = null,
): BrowserHere {
  return useBrowserHereFor(machines, useHereId(), deploymentId);
}
