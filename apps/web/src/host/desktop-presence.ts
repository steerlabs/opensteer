import type { PresenceProver } from "@opensteer/client/host";
import { DeploymentIdSchema } from "@opensteer/core";
import type { OpensteerDesktopBridge } from "@opensteer/protocol/desktop";

/**
 * How this window proves the person present: inside the Mac app, the Mac prompts (Touch ID) and
 * its device key signs; in a plain browser nothing can, so the person signs in again.
 */
export function desktopPresenceProver(
  bridge: () => Pick<OpensteerDesktopBridge, "provePresence"> | null | undefined,
  deploymentId: () => string | null | undefined,
): PresenceProver {
  return async (ask) => {
    const prove = bridge()?.provePresence;
    const deployment = DeploymentIdSchema.safeParse(deploymentId());
    if (!prove || !deployment.success) return "unavailable";
    const result = await prove({ deploymentId: deployment.data, ...ask }).catch(() => null);
    if (result?.status === "proven") return result.proof;
    return result?.status === "cancelled" ? "cancelled" : "unavailable";
  };
}
