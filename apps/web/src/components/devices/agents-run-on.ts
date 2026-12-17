import { resolveHostHomeKind } from "@opensteer/core";
import { agentsRunOn, homeKind, type AgentsRunOnView } from "@opensteer/client/computers";
import type { ClientConnection } from "@opensteer/client/connections";
import type { HostSnapshot } from "@opensteer/client/host";
import type { DesktopDeploymentSummary } from "@opensteer/protocol/desktop";
import { useOptionalShell } from "../app-shell.js";
import { useConnectionNotice } from "../connection-shell.js";
import { useHereId } from "../computers/here.js";

/**
 * Where the agents run, from what the Home already says: the sidebar's line and the Settings
 * footer read this, so both name the same computer in the same words. It never starts an Account
 * read; a Cloud Computer is known by the Home's own word for what it is.
 *
 * How that computer is now follows the same connection the pill reads (the shell's, unless one
 * is given), so the dot turns the moment the pill says the computer is asleep or not responding,
 * rather than when the Home's list next arrives.
 */
export function useAgentsRunOn(
  snapshot: Pick<HostSnapshot, "deploymentId" | "identityConfig" | "machines">,
  desktopDeployment: DesktopDeploymentSummary | null | undefined,
  connection?: ClientConnection | null,
): AgentsRunOnView | null {
  const hereId = useHereId();
  const shellConnection = useOptionalShell()?.hostClient.connection ?? null;
  const notice = useConnectionNotice(connection === undefined ? shellConnection : connection);
  const hostedHere = desktopDeployment?.onThisComputer === true;
  return agentsRunOn({
    machines: snapshot.machines,
    hereId,
    hostedHere,
    notice,
    home: homeKind({
      exposure: snapshot.identityConfig?.exposure,
      homeKind: resolveHostHomeKind(snapshot.identityConfig),
      deploymentId: snapshot.deploymentId,
      hostedHere,
      account: null,
    }),
  });
}
