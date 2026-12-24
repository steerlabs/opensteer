import type { HostClient } from "@opensteer/client/host";
import type { ReactNode } from "react";
import { useConnectionReady, useShowsLive } from "../ui/connection-live.js";
import { DeploymentGate } from "./deployment-gate.js";

/**
 * A page of what one Home says. Until something of it was read, only a Home that answers is spoken
 * for: the page, with its own "couldn't load" or "it is gone", is drawn while the Home is
 * connected. A Home that can't be reached has the gate stand in the page's place, which says why,
 * with Try again; what holds the page keeps reading, so it draws by itself once the Home is back.
 * What was read stays on screen whatever the connection does.
 */
export function HostPage(props: {
  readonly children: ReactNode;
  readonly deploymentId: string;
  /** Instead of the plain gate, for a page whose bar goes with it. */
  readonly gate?: ReactNode;
  readonly host: HostClient;
  /** Drawn while a Home just lost, or not reached yet, may still answer. */
  readonly loading: ReactNode;
  /** What the page is about was read, so it has something true to show. */
  readonly read: boolean;
}): ReactNode {
  const ready = useConnectionReady(props.host.connection);
  const live = useShowsLive(props.host.connection);
  if (props.read || ready) return props.children;
  if (live) return props.loading;
  return props.gate ?? <DeploymentGate deploymentId={props.deploymentId} />;
}
