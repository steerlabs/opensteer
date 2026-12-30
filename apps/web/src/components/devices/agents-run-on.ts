import { resolveHostHomeKind } from "@opensteer/core";
import { useSyncExternalStore } from "react";
import { useCloudComputerStore } from "@opensteer/client/react";
import { useCloudComputerAccount } from "../settings/sections/cloud-computer.js";
import { agentsRunOn, homeKind, type AgentsRunOnView } from "@opensteer/client/computers";
import type { ClientConnection } from "@opensteer/client/connections";
import type { HostSnapshot } from "@opensteer/client/host";
import type { DesktopDeploymentSummary } from "@opensteer/protocol/desktop";
import { useConnectionNotice } from "../connection-shell.js";
import { useHereId } from "../computers/here.js";

const noSubscription = () => () => {};

/**
 * Where the agents run, from the Home and any Account view Devices already read.
 * The footer observes that view without starting a read.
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
  const store = useCloudComputerStore(useCloudComputerAccount());
  const read = () => store?.getSnapshot().views ?? null;
  const account = useSyncExternalStore(store?.subscribe ?? noSubscription, read, read);
  const hostedHere = desktopDeployment?.onThisComputer === true;
  return agentsRunOn({
    machines: snapshot.machines,
    hereId,
    hostedHere,
    notice,
    environments: snapshot.environments,
    home: homeKind({
      exposure: snapshot.identityConfig?.exposure,
      homeKind: resolveHostHomeKind(snapshot.identityConfig),
      deploymentId: snapshot.deploymentId,
      hostedHere,
      account,
    }),
  });
}
