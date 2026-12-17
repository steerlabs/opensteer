import type { PresenceProver } from "@opensteer/client/host";
import { DeploymentIdSchema } from "@opensteer/core";
import type { OpensteerDesktopBridge } from "@opensteer/protocol/desktop";

/**
 * How this window proves the person present: inside the Mac app, the Mac prompts (Touch ID) and
 * its device key signs, or, on a Mac without Touch ID, the person signs in to their account again
 * and the Home reads this session as signed in just now; in a plain browser nothing can, so the
 * person signs in again. The Mac app is given the whole command: it works out what it signs and
 * the prompt's words from that itself.
 */
export function desktopPresenceProver(
  bridge: () => Pick<OpensteerDesktopBridge, "provePresence"> | null | undefined,
  deploymentId: () => string | null | undefined,
): PresenceProver {
  return async (ask) => {
    const prove = bridge()?.provePresence;
    const deployment = DeploymentIdSchema.safeParse(deploymentId());
    if (!prove || !deployment.success) return "unavailable";
    const { subject, ...named } = ask;
    const asked = { deploymentId: deployment.data, ...named };
    // An app older than `subject` refuses it before asking anything: ask it as it was asked then.
    const proving = subject ? prove({ ...asked, subject }).catch(() => prove(asked)) : prove(asked);
    const result = await proving.catch(() => null);
    if (result?.status === "proven") return result.proof;
    if (result?.status === "signed-in-again") return "signed-in-again";
    return result?.status === "cancelled" ? "cancelled" : "unavailable";
  };
}
