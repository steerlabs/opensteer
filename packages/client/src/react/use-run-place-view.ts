import { workspaceBrowsers } from "../host/browser-controller.js";
import { useMemo } from "react";
import type { TabKind } from "@opensteer/core";
import type { MediaSubscribeTarget } from "@opensteer/media";
import type { RunPlace } from "../host/run-place.js";
import type { HostClient } from "../host/client.js";
import { mediaTargetForTab } from "../host/media-targets.js";
import { runPlaceActing } from "../host/run-page.js";
import { runPlacePictureSession } from "../host/run-place.js";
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
   * A phone place's Run session and computer, whose display stream shows its screen: a phone's
   * screen shows on the display socket until phones move to the media plane. Null for any other
   * place, and while this tab's activity is not the Run's.
   */
  readonly sessionId?: string | null;
  readonly machineId?: string | null;
  /**
   * What a page or Mac window place's view subscribes to on the media plane
   * (`mediaTargetForTab`): a page's browser target, a window's tab source. Null while a page is
   * not bound to this device, for a phone, and for a tab that is gone.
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
  const { destination, binding, sessionId } = useRunPlaceBinding(hostClient, entry);
  const tabId = entry?.data.tabId ?? null;
  const tab = useTab(hostClient, tabId);
  const activity = usePlaceActivity(hostClient, tabId ?? "");
  const acting = useHostSelector(hostClient, (snapshot) =>
    entry === null ? false : runPlaceActing(entry, snapshot, activity, threadId),
  );
  const viewer = useHostSelector(hostClient, () =>
    tabId === null ? null : workspaceBrowsers(hostClient).forTab(tabId).tabViewer(tabId),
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
            ...(tab?.kind === "phone"
              ? {
                  sessionId: runPlacePictureSession(sessionId, entry.runId, activity),
                  machineId: tab.computer.computerId,
                }
              : {}),
            target: tab ? mediaTargetForTab(tab, viewer) : null,
            kind: tab?.kind ?? (entry.data.site === null ? "window" : "page"),
            title: entry.data.title,
            site: entry.data.site,
          },
    [activity, binding, destination, entry, sessionId, tab, viewer],
  );
  return { acting, entry, place };
}
