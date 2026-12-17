import { removeOtherDevice, type HostClient } from "@opensteer/client/host";
import type { MachineSummary } from "@opensteer/protocol";
import { thisPhoneNoun } from "../computers/phone-noun.js";
import { confirmDestructive } from "./confirm.js";
import { deviceRemoval } from "./device-page-model.js";
import { isThisPhone } from "./phone-screen-model.js";

export function isThisPhoneDevice(
  enrollment:
    | { readonly state: string; readonly deploymentId: string; readonly runnerId?: string }
    | null
    | undefined,
  deploymentId: string,
  machine: Pick<MachineSummary, "id" | "selfRunnerId">,
): boolean {
  return (
    enrollment?.state === "enrolled" &&
    enrollment.runnerId !== undefined &&
    isThisPhone(machine, enrollment.runnerId) &&
    enrollment.deploymentId === deploymentId
  );
}

/** Shared remove confirmation + command for removing another device on mobile. */
export function confirmRemoveOtherDevice(input: {
  readonly hostClient: HostClient;
  readonly machine: Parameters<typeof deviceRemoval>[0];
  readonly profiles: Parameters<typeof deviceRemoval>[1]["profiles"];
  readonly deploymentName?: string;
  readonly run: (work: () => Promise<unknown>) => void;
  readonly onRemoved?: () => void;
}): void {
  const removal = deviceRemoval(input.machine, {
    noun: thisPhoneNoun,
    profiles: input.profiles,
    environments: input.hostClient.getSnapshot().environments,
    thisDevice: false,
    ...(input.deploymentName ? { deploymentName: input.deploymentName } : {}),
  });
  if (!removal) return;
  confirmDestructive({
    title: removal.title,
    message: removal.message,
    confirm: removal.confirm,
    onConfirm: () =>
      input.run(() =>
        removeOtherDevice(input.hostClient, input.machine.id).then(() => input.onRemoved?.()),
      ),
  });
}
