import {
  pageOpenTarget,
  resolveTabLinkStandIn,
  type BrowserHere,
  type BrowserIdentityOpenInput,
  type HostClient,
  type HostSnapshot,
} from "@opensteer/client/host";
import { DeviceIdSchema, TabTargetSchema, type TabTarget } from "@opensteer/core";
import { useMemo } from "react";
import { useHereDeviceId } from "../computers/here-device.js";
import { useLocalBrowserProfiles, useLocalBrowserRunner } from "./local-tabs.js";

/** Where this phone browses from: the Runner it is here, and whether its own browser is running. */
export function useBrowserHere(hostClient: HostClient, deploymentId: string): BrowserHere {
  const localRunner = useLocalBrowserRunner(hostClient);
  const localProfileIds = useLocalBrowserProfiles(hostClient);
  const runnerId = useHereDeviceId(deploymentId) ?? localRunner;
  return useMemo(
    () =>
      localRunner === null
        ? { runnerId, local: false }
        : { runnerId: localRunner, local: true, localProfileIds },
    [localProfileIds, localRunner, runnerId],
  );
}

/** The tab to open. This phone's own Guest is named by its Runner, so it opens while offline too. */
export function pageTargetFrom(
  input: BrowserIdentityOpenInput,
  url: string,
  here: BrowserHere,
  machines: HostSnapshot["machines"],
): TabTarget {
  return input.identity.kind === "guest" &&
    here.local &&
    here.runnerId !== null &&
    input.placement?.runnerId === here.runnerId
    ? { kind: "page", guest: true, computerId: DeviceIdSchema.parse(here.runnerId), url }
    : pageOpenTarget(input, url, machines);
}

/**
 * A link inside a tab stays in that tab's browser. The Host takes no new tab in the profile an AI
 * engine signs in with, nor in one that is gone, so a link there opens as a new tab here would.
 */
export function tabLinkTarget(
  hostClient: HostClient,
  here: BrowserHere,
  tab: { readonly profileId: string | undefined; readonly computerId: string },
  url: string,
): TabTarget {
  const { computerId, profileId } = tab;
  if (profileId === undefined)
    return TabTargetSchema.parse({ kind: "page", url, guest: true, computerId });
  const snapshot = hostClient.getSnapshot();
  const standIn = resolveTabLinkStandIn({
    snapshot,
    here,
    preference: hostClient.browserPreferences.browserChoice,
    tabProfileId: profileId,
  });
  return standIn
    ? pageTargetFrom(standIn, url, here, snapshot.machines)
    : TabTargetSchema.parse({ kind: "page", url, profileId });
}
