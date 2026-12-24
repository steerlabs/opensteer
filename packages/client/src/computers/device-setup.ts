import { DeviceIdSchema } from "@opensteer/core";
import type { HostClient } from "../host/client.js";
import { mutationIdempotencyKey } from "../host/host-session-client.js";

export async function cancelDeviceSetup(
  hostClient: Pick<HostClient, "dispatch" | "refresh">,
  enrollmentId: string,
): Promise<"cancelled" | "joined"> {
  const result = await hostClient.dispatch({
    enrollmentId,
    idempotencyKey: mutationIdempotencyKey(`device-setup-cancel:${enrollmentId}`),
    type: "runner.enrollment.retire",
  });
  if (result.type !== "runner.enrollment.retire") throw new Error("Cancelling didn’t finish.");
  await hostClient.refresh();
  return result.state === "consumed" ? "joined" : "cancelled";
}

/** Keeps a computer awake for agents while it is plugged in, or lets it sleep again. */
export async function setKeepAwake(
  hostClient: Pick<HostClient, "dispatch" | "refresh">,
  deviceId: string,
  on: boolean,
): Promise<void> {
  await hostClient.dispatch({
    type: "machine.keepAwake.set",
    idempotencyKey: mutationIdempotencyKey(`keep-awake:${deviceId}`),
    deviceId: DeviceIdSchema.parse(deviceId),
    on,
  });
  await hostClient.refresh({ resources: ["machine"] });
}
