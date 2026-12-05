import { useMemo } from "react";
import type { TabKind } from "@opensteer/core";
import type { MediaSubscribeTarget } from "@opensteer/media";
import type { RunPlace } from "../host/run-place.js";
import type { HostClient } from "../host/client.js";
import { mediaTargetForTab } from "../host/media-targets.js";
import { runPlaceActing } from "../host/run-page.js";
import type { TabDestination } from "../host/surfaces.js";
import { useHostSelector } from "./use-host-snapshot.js";
import { usePlaceActivity, useRunPlace, useRunPlaceBinding } from "./use-places.js";
import { useTab } from "./use-tabs.js";

export interface RunPlaceView {
  readonly placeKey: string;
  readonly destination: TabDestination | null;
  readonly binding?: TabDestination | null;
  /** The page session this device's view of a page tab is bound to. */
  readonly pageSession?: string | null;
  /**
   * What the place's view subscribes to on the media plane, for every place kind
   * (`mediaTargetForTab`): a page's browser target, a window's or phone's tab source. Null while
   * a page is not bound to this device, and for a tab that is gone.
   */
  readonly target: MediaSubscribeTarget | null;
  readonly title: string;
  readonly site: string | null;
  readonly kind: TabKind;
}

/** A conversation's Run place as both of its pictures show it, with whether its agent acts there now. */
export function useRunPlaceView(
  hostClient: HostClient,
  runId: string | null,
  threadId: string,
): {
  readonly acting: boolean;
  readonly entry: RunPlace | null;
  readonly place: RunPlaceView | null;
} {
  const entry = useRunPlace(hostClient, runId);
  const { destination, binding } = useRunPlaceBinding(hostClient, entry);
  const tabId = entry?.data.tabId ?? null;
  const tab = useTab(hostClient, tabId);
  const activity = usePlaceActivity(hostClient, tabId ?? "");
  const acting = useHostSelector(hostClient, (snapshot) =>
    entry === null ? false : runPlaceActing(entry, snapshot, activity, threadId),
  );
  const viewer = useHostSelector(hostClient, () =>
    tabId === null ? null : hostClient.tabViewer(tabId),
  );
  const place = useMemo<RunPlaceView | null>(
    () =>
      entry === null
        ? null
        : {
            placeKey: entry.data.tabId,
            destination,
            binding,
            pageSession: viewer?.kind === "page" ? viewer.sessionId : null,
            target: tab ? mediaTargetForTab(tab, viewer) : null,
            kind: tab?.kind ?? (entry.data.site === null ? "window" : "page"),
            title: entry.data.title,
            site: entry.data.site,
          },
    [binding, destination, entry, tab, viewer],
  );
  return { acting, entry, place };
}
