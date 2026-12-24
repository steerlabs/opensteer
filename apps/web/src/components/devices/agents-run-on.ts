import { resolveHostHomeKind } from "@opensteer/core";
import { agentsRunOn, homeKind, type AgentsRunOnView } from "@opensteer/client/computers";
import type { ClientConnection } from "@opensteer/client/connections";
import type { HostSnapshot } from "@opensteer/client/host";
import type { DesktopDeploymentSummary } from "@opensteer/protocol/desktop";
import { useConnectionNotice } from "../connection-shell.js";
import { useHereId } from "../computers/here.js";

/**
 * Where the agents run, from what the Home already says, for the Settings footer. It never starts
 * an Account read; a Cloud Computer is known by the Home's own word for what it is.
 *
 * How that computer is now follows the same connection the pill reads, so the dot turns the moment
 * the pill says the computer is asleep or not responding, rather than when the Home's list next
 * arrives.
 */
export function useAgentsRunOn(
  snapshot: Pick<HostSnapshot, "deploymentId" | "environments" | "identityConfig" | "machines">,
  desktopDeployment: DesktopDeploymentSummary | null | undefined,
  connection: ClientConnection | null,
): AgentsRunOnView | null {
  const hereId = useHereId();
  const notice = useConnectionNotice(connection);
  const hostedHere = desktopDeployment?.onThisComputer === true;
  return agentsRunOn({
    machines: snapshot.machines,
    hereId,
    hostedHere,
    notice,
    wakeable: snapshot.environments.some(
      ({ can, connected, kind }) => kind === "main" && !connected && can.wakeWorkspace === true,
    ),
    home: homeKind({
      exposure: snapshot.identityConfig?.exposure,
      homeKind: resolveHostHomeKind(snapshot.identityConfig),
      deploymentId: snapshot.deploymentId,
      hostedHere,
      account: null,
    }),
  });
}
