import type { HostClient, RequestTarget, WaitingRequestView } from "@opensteer/client/host";
import { useAsksWithoutRow, useStandingAskIn } from "@opensteer/client/react";
import { useAskInView } from "./asks-in-view.js";
import { usePopUps } from "./pop-up.js";

/** Every question no row of the task list carries, each a pop-up until it is answered. */
export function StandingAsks({
  hostClient,
  onOpen,
}: {
  readonly hostClient: HostClient;
  readonly onOpen: (target: RequestTarget) => void;
}) {
  const asks = useAsksWithoutRow(hostClient);
  return asks.map((ask) => (
    <StandingAsk ask={ask} hostClient={hostClient} key={ask.request.id} onOpen={onOpen} />
  ));
}

function StandingAsk({
  ask,
  hostClient,
  onOpen,
}: {
  readonly ask: WaitingRequestView;
  readonly hostClient: HostClient;
  readonly onOpen: (target: RequestTarget) => void;
}) {
  const here = useAskInView(ask.request.id);
  useStandingAskIn(usePopUps(), hostClient, ask, { here, onOpen });
  return null;
}
