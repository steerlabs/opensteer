import { requestScope, type HostClient, type HostSnapshot } from "@opensteer/client/host";
import { useHostSelector } from "@opensteer/client/react";
import { requestOrigin, type Request } from "@opensteer/core";
import { useEffect, useState } from "react";
import { useLocation } from "react-router";
import { focusedRequest } from "../agent-view.js";
import { useShell } from "../app-shell.js";
import { RequestStack, useDockedRequests } from "../input-surface.js";

const scope = requestScope({ kind: "home" });

const selectHomeAsks = (snapshot: HostSnapshot): readonly Request[] =>
  snapshot.waitingRequests
    .filter(({ request }) => requestOrigin(request).kind === "home")
    .map(({ request }) => request);

const sameRequests = (left: readonly Request[], right: readonly Request[]) =>
  left.length === right.length && left.every((request, index) => request === right[index]);

export function useHomeAsks(hostClient: HostClient): readonly Request[] {
  return useHostSelector(hostClient, selectHomeAsks, sameRequests);
}

/**
 * What the Home itself asks the person, which belongs to no task and no connected agent: answered
 * in place on Home, above the composer, where Needs you and a notification for one land.
 */
export function HomeAsks() {
  const { hostClient } = useShell();
  const location = useLocation();
  const requests = useHomeAsks(hostClient);
  const items = useDockedRequests(hostClient, scope, requests, false);
  const [chosen, setChosen] = useState<string | null>(null);
  const focus = focusedRequest(location.state);
  useEffect(() => setChosen(focus), [focus, location.key]);
  if (items.length === 0) return null;
  const openId =
    items.find((item) => item.surface.request.id === chosen)?.surface.request.id ??
    items[0]!.surface.request.id;
  return (
    <section aria-label="Needs you" className="home-asks">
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
