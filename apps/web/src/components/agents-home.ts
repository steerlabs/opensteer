import { resolveHostHomeKind } from "@opensteer/core";
import { homeKind, hostsDeployment } from "@opensteer/client/computers";
import type { AwayHome } from "@opensteer/client/feedback";
import type { HostSnapshot } from "@opensteer/client/host";

/**
 * The computer this Opensteer's agents run on, as the words for it not answering need it: what it
 * is, by the Home's own word, and its name. Unknown until the Home has said: a person's computer.
 */
export function agentsHomeOf(
  snapshot: Pick<HostSnapshot, "deploymentId" | "identityConfig" | "machines">,
  hostedHere: boolean,
): { readonly kind: AwayHome; readonly name: string | null } {
  const identity = snapshot.identityConfig;
  const fact = homeKind({
    exposure: identity?.exposure,
    homeKind: resolveHostHomeKind(identity),
    deploymentId: snapshot.deploymentId,
    hostedHere,
    account: null,
  });
  return {
    kind: fact.kind === "cloud" ? "cloud" : fact.kind === "server" ? "server" : "computer",
    name: snapshot.machines.find(hostsDeployment)?.name ?? null,
  };
}
