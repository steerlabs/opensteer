import type { Request } from "@opensteer/core";
import { useEffect, useState } from "react";
import { useLocation } from "react-router";
import { focusedRequest } from "./workspace/navigation.js";
import { useShell } from "./app-shell.js";
import { RequestStack, useDockedRequests } from "./input-surface.js";

/** What is asked, answered in place. */
export function AskCards({
  label,
  page,
  requests,
  scope,
}: {
  readonly label: string;
  /** Whether they stand on a page about something, which stays what the person looks at. */
  readonly page: boolean;
  readonly requests: readonly Request[];
  readonly scope: string;
}) {
  const { hostClient } = useShell();
  const location = useLocation();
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
