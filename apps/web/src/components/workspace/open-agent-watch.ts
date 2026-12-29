import {
  agentLiveOf,
  agentWatchPlace,
  agentWatchTab,
  type HostClient,
} from "@opensteer/client/host";
import type { AgentConnectionId } from "@opensteer/core";
import { agentViewPath, type WorkspaceNavigation } from "./navigation.js";
import { taskAppWatch } from "./task-app-watch.js";
import { followWatch } from "./watch-follow.js";

/**
 * Watch on a connected agent, from its view's dock: the person's click opens the place the
 * agent works in, beside its view. A Mac app it is acting in right now comes first; then the
 * tab the Home says it works in (or, naming none, the page it holds); then a Mac app it holds;
 * then its view alone, which waits for a place. Watch's click lasts: it moves with the agent
 * from place to place while the person chooses nothing else.
 */
export function watchAgent(
  nav: WorkspaceNavigation,
  client: HostClient,
  connectionId: AgentConnectionId,
): void {
  const snapshot = client.getSnapshot();
  const place = agentWatchPlace(agentLiveOf(snapshot, connectionId));
  const computerId = place?.kind === "computer" ? place.computerId : null;
  const app = taskAppWatch({
    hostConnected: snapshot.connection === "connected",
    machines: snapshot.machines,
    owner: { kind: "agent", connectionId },
    computerId,
  });
  const page = agentWatchTab(snapshot, connectionId, place);
  const opensPage = !!page && (!!place || !app?.acting);
  const path = agentViewPath(connectionId);
  if (opensPage && page) nav.showPlaceWithConversation({ kind: "tab", tabId: page.tabId }, path);
  else nav.openConversation(path, { watch: true });
  if (place || !app || opensPage)
    followWatch({
      client,
      nav,
      connectionId,
      shown: opensPage ? (page?.tabId ?? null) : null,
      computerId,
    });
}
