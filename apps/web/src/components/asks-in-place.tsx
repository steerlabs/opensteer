import {
  asksWithoutRow,
  requestScope,
  type HostClient,
  type HostSnapshot,
} from "@opensteer/client/host";
import { useHostSelector } from "@opensteer/client/react";
import { requestOrigin, type Request } from "@opensteer/core";
import { useCallback, useEffect, useState } from "react";
import { useLocation } from "react-router";
import { focusedRequest } from "./agent-view.js";
import { useShell } from "./app-shell.js";
import { RequestStack, useDockedRequests } from "./input-surface.js";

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

function AsksInPlace({
  label,
  page = false,
  scope,
  select,
}: {
  readonly label: string;
  /** Whether they stand on a page about something, which stays what the person looks at. */
  readonly page?: boolean;
  readonly scope: string;
  readonly select: (snapshot: HostSnapshot) => readonly Request[];
}) {
  const { hostClient } = useShell();
  const location = useLocation();
  const requests = useHostSelector(hostClient, select, sameRequests);
  const items = useDockedRequests(hostClient, scope, requests, false);
  const [chosen, setChosen] = useState<string | null>(null);
  const focus = focusedRequest(location.state);
  useEffect(() => setChosen(focus), [focus, location.key]);
  if (items.length === 0) return null;
  const openId =
    items.find((item) => item.surface.request.id === chosen)?.surface.request.id ??
    items[0]!.surface.request.id;
  return (
    <section aria-label={label} className="asks-in-place" data-page-asks={page || undefined}>
      <RequestStack
        disabled={false}
        items={items}
        onOpen={setChosen}
        openId={openId}
        scope={scope}
      />
    </section>
  );
}
