import {
  resolveDeviceDisplayName,
  schedulesClient,
  type HostClient,
  type HostSnapshot,
} from "@opensteer/client/host";
import { useSchedules } from "@opensteer/client/react";

export type AutomationsRead = ReturnType<typeof useAutomations>;

/** Scheduled and All automations share one read for the current Home and viewer. */
export function useAutomations(hostClient: HostClient, active = true) {
  const { data: summaries, error } = useSchedules(hostClient, undefined, active);
  return {
    summaries,
    error,
    retry: () =>
      void schedulesClient(hostClient)
        .list.refresh()
        .catch(() => undefined),
  };
}

/** The computer an automation runs on: its conversation's work location. */
export function machineOf(
  snapshot: Pick<HostSnapshot, "environments" | "removedDevices" | "threads">,
  anchorThreadId: string,
): string | null {
  const environmentId = snapshot.threads.find(({ id }) => id === anchorThreadId)?.environmentId;
  return resolveDeviceDisplayName({
    environmentId,
    environments: snapshot.environments,
    removedDevices: snapshot.removedDevices,
  });
}
