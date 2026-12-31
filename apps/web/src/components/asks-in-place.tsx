import {
  asksWithoutRow,
  requestScope,
  requestsWaitingOn,
  type HostClient,
  type HostSnapshot,
} from "@opensteer/client/host";
import { useHostSelector } from "@opensteer/client/react";
import { requestOrigin, type Request } from "@opensteer/core";
import { useCallback, useState } from "react";
import { useShell } from "./app-shell.js";
import { later } from "./later.js";

const homeScope = requestScope({ kind: "home" });
const selectHomeAsks = (snapshot: HostSnapshot): readonly Request[] =>
  snapshot.waitingRequests
    .filter(({ request }) => requestOrigin(request).kind === "home")
    .map(({ request }) => request);

export function useHomeAsks(hostClient: HostClient): readonly Request[] {
  return useHostSelector(hostClient, selectHomeAsks, sameRequests);
}

/**
 * What the Home itself asks the person, which belongs to no task and no connected agent: answered
 * in place on Home, above the composer, where a notification and the pop-up for one lead.
 */
export function HomeAsks() {
  return <AsksInPlace label="Questions from Opensteer" scope={homeScope} select={selectHomeAsks} />;
}

/** What an automation asks in a task of its own, which no row of the task list says: on its page. */
export function AutomationAsks({ threadId }: { readonly threadId: string }) {
  const select = useCallback(
    (snapshot: HostSnapshot) =>
      asksWithoutRow(snapshot)
        .filter(({ request }) => request.originatingThreadId === threadId)
        .map(({ request }) => request),
    [threadId],
  );
  return (
    <AsksInPlace label="Questions from this automation" page scope={threadId} select={select} />
  );
}

const sameRequests = (left: readonly Request[], right: readonly Request[]) =>
  left.length === right.length && left.every((request, index) => request === right[index]);

const AskCards = later(async () => (await import("./ask-cards.js")).AskCards);

function AsksInPlace(props: {
  readonly label: string;
  /** Whether they stand on a page about something, which stays what the person looks at. */
  readonly page?: boolean;
  readonly scope: string;
  readonly select: (snapshot: HostSnapshot) => readonly Request[];
}) {
  const { hostClient } = useShell();
  const requests = useHostSelector(hostClient, props.select, sameRequests);
  // The cards also hold what is asked by work this task handed out, with nothing of its own to ask.
  const waiting = useHostSelector(
    hostClient,
    useCallback(
      (snapshot: HostSnapshot) =>
        requestsWaitingOn(snapshot.waitingRequests, props.scope).length > 0,
      [props.scope],
    ),
  );
  // Kept once there was one: a card says how it went after its request is gone.
  const [asked, setAsked] = useState(false);
  if ((requests.length > 0 || waiting) && !asked) setAsked(true);
  return asked ? (
    <AskCards
      label={props.label}
      page={props.page ?? false}
      requests={requests}
      scope={props.scope}
    />
  ) : null;
}
