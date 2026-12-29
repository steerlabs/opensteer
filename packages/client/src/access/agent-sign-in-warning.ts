import type { AgentGrant } from "@opensteer/core";
import type { MachineSummary } from "@opensteer/protocol";

/** Only proposals the person reviews before approving can acknowledge the warning.
 * A switch on a connected agent takes effect before its new detail appears. */
export function signInWarningBeforeAgreement(
  grant: AgentGrant,
  action: "connection.authorize" | "connection.token.create" | "connection.update",
  machines: readonly MachineSummary[],
) {
  return (
    action !== "connection.update" &&
    (grant.scope === "everything" ||
      grant.resources.some(
        (r) =>
          r.kind === "browser-profile" ||
          (r.kind === "device" &&
            machines.some(
              (m) => m.id === r.deviceId && m.kind !== "phone" && m.kind !== "agent-phone",
            )),
      ))
  );
}
