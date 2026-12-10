import { watchPage, watchSessionPlace, type HostClient } from "@opensteer/client/host";
import type { Request } from "@opensteer/core";
import type { WorkspaceNavigation } from "./navigation.js";
import { taskAppWatch } from "./task-app-watch.js";
import { followWatch } from "./watch-follow.js";

/** The request a session is asking, as the Home lists what waits on the person. */
export interface SessionWaiting {
  readonly request: Pick<Request, "id" | "originatingThreadId">;
  readonly presentation?: { readonly threadId: string } | null | undefined;
}

/**
 * Opens a session in its existing task view: watching it, or at its Request when it asks one.
 * The Agents roster and the count of questions waiting both open a session through this, so an
 * agent's question lands in the same place whichever of them the person followed.
 */
export function openSessionTask(
  nav: WorkspaceNavigation,
  client: HostClient | null,
  threadId: string,
  waiting?: SessionWaiting | null,
): void {
  const id = waiting?.presentation?.threadId ?? waiting?.request.originatingThreadId ?? threadId;
  // Watch lands where the task's agent is working, by the person's click only. A Mac app it is
  // acting in right now comes first. Then the tab the Home says its connected agent is working
  // in (or, naming none, the page it holds), then a Mac app it holds, then the task alone.
  const snapshot = client?.getSnapshot();
  const current = snapshot && !waiting ? watchSessionPlace(snapshot, id) : null;
  const computerId = current?.computerId ?? null;
  const app = snapshot
    ? taskAppWatch({
        hostConnected: snapshot.connection === "connected",
        machines: snapshot.machines,
        threadId: id,
        computerId,
      })
    : null;
  // Review opens the Request it is about; only Watch lands on a page.
  const page = snapshot && !waiting ? watchPage(snapshot, id) : null;
  const opensPage = !!page && (!!current || !app?.acting);
  if (opensPage && page) {
    nav.showPlaceWithConversation({ kind: "tab", tabId: page.tabId }, nav.threadPath(id));
  } else {
    nav.openConversation(nav.threadPath(id), {
      ...(waiting ? { focusRequest: waiting.request.id } : {}),
      ...(!waiting || app ? { watch: true } : {}),
    });
  }
  // Watch's click lasts: it lands on the task's page when that reaches this client, and moves
  // with the task's work from page to page while the person chooses nothing else. A Mac app
  // the task holds is watched as before.
  if (client && !waiting && (current || !app || opensPage))
    followWatch({
      client,
      nav,
      threadId: id,
      shown: opensPage ? (page?.tabId ?? null) : null,
      computerId,
    });
}
