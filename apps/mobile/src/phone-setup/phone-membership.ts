import { deviceMembership, type DeviceMembership } from "@opensteer/client/computers";
import { RunnerIdSchema } from "@opensteer/core";
import type { IphoneAppsState } from "../iphone-apps/controller.js";

/** Whether this phone is a device of an Opensteer, and what is left to do for it to be one. */
export function phoneMembership(input: {
  readonly deploymentId: string;
  readonly iphone: IphoneAppsState;
}): DeviceMembership | { readonly state: "elsewhere"; readonly deploymentName: string } {
  const { enrollment, pendingErasure, supported } = input.iphone.snapshot;
  if (enrollment !== null && enrollment.deploymentId !== input.deploymentId)
    return { state: "elsewhere", deploymentName: enrollment.deploymentName };
  const progress = input.iphone.phoneSetups?.[input.deploymentId];
  return deviceMembership({
    applicable: supported && pendingErasure !== true,
    authenticated: true,
    hosting: false,
    membership: {
      generation: 0,
      enrolled: enrollment?.state === "enrolled",
      runnerId: RunnerIdSchema.safeParse(enrollment?.runnerId).data ?? null,
      state:
        input.iphone.removedFrom?.deploymentId === input.deploymentId
          ? "removed"
          : enrollment !== null
            ? "active"
            : "none",
    },
    finishSetupReason:
      enrollment?.state === "pending" || (progress !== undefined && !progress.deferred)
        ? "Finish setting up this phone"
        : null,
    settingUp: input.iphone.adding === input.deploymentId,
  });
}
