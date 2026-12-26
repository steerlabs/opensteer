import { deviceElsewhere } from "@opensteer/client/computers";
import {
  browserChoices,
  browserIdentity,
  hostedPlaces,
  type HostedBrowser,
  type PlaceBrowserIdentity,
  type BrowserHere,
  openableUrl,
  hostedIdentity,
  placeOf,
  sameIdentity,
  type BrowserIdentityChoice,
  type HostClient,
} from "@opensteer/client/host";
import { useHostSelector } from "@opensteer/client/react";
import type { Tab } from "@opensteer/core";
import type { NativeMenuOption, NativeMenuSection } from "../thread/composer-menu.js";
import { ToolbarMenu } from "./toolbar.js";

/** The native menu lists destinations directly, with no intervening picker. */
export function PageProfileMenu(props: {
  hostClient: HostClient;
  here: BrowserHere;
  onManage: () => void;
  tab: Tab;
  url: string | null;
  onOpenTab: (url: string, identity: BrowserIdentityChoice) => void;
  pageActions: readonly NativeMenuSection[];
}) {
  const { hostClient, here, tab } = props;
  const machines = useHostSelector(hostClient, (s) => s.machines);
  const browserProfiles = useHostSelector(hostClient, (s) => s.browserProfiles);
  const browserPlacements = useHostSelector(hostClient, (s) => s.browserPlacements);
  const identityConfig = useHostSelector(hostClient, (s) => s.identityConfig);
  const connection = useHostSelector(hostClient, (s) => s.connection);
  const { identity } = placeOf(tab, browserProfiles);
  if (!identity) return null;
  const device = deviceElsewhere(machines, tab.computer.computerId, here.runnerId);
  const where = device?.name ?? (hostedIdentity(tab.tabId) ? tab.computer.name : null);
  const url = openableUrl(props.url ?? undefined);
  const destinations: NativeMenuOption[] = [];
  if (/^https?:\/\//iu.test(url)) {
    for (const choice of browserChoices(
      { machines, browserProfiles, browserPlacements, identityConfig, connection },
      here,
    )) {
      if (!choice.available || sameIdentity(choice.identity, identity)) continue;
      destinations.push({
        id: choice.identity.kind === "guest" ? "guest" : choice.identity.profileId,
        label: "Open in " + choice.presentation.name,
        ...(choice.device ? { detail: choice.device.name } : {}),
        ...(choice.presentation.kind === "profile" ? { mark: choice.presentation } : {}),
        onPress: () => props.onOpenTab(url, choice.identity),
      });
    }
  }
  return (
    <ProfileMenu
      identity={identity}
      where={where}
      destinations={destinations}
      onManage={props.onManage}
      pageActions={props.pageActions}
    />
  );
}

export function LaunchProfileMenu({
  client,
  browser,
  onManage,
}: {
  client: HostClient;
  browser: HostedBrowser;
  onManage: () => void;
}) {
  const profiles = useHostSelector(client, (s) => s.browserProfiles);
  const placements = useHostSelector(client, (s) => s.browserPlacements);
  const { profileId, browserId } = browser.placement;
  const where =
    hostedPlaces(placements).find((row) => row.browserId === browserId)?.placement.label ??
    "Cloud Computer";
  return (
    <ProfileMenu
      identity={browserIdentity(profileId, profiles)}
      where={where}
      onManage={onManage}
    />
  );
}

function ProfileMenu({
  identity,
  where,
  destinations = [],
  pageActions = [],
  onManage,
}: {
  identity: PlaceBrowserIdentity;
  where: string | null;
  destinations?: readonly NativeMenuOption[];
  pageActions?: readonly NativeMenuSection[];
  onManage: () => void;
}) {
  return (
    <ToolbarMenu
      inOrder
      label={`Using ${identity.name}. ${pageActions.length ? "Profile and page options" : "Profile options"}`}
      title={where ? `Using ${identity.name} · ${where}` : `Using ${identity.name}`}
      mark={identity.kind === "profile" ? identity : undefined}
      symbol="person.crop.circle"
      sections={[
        destinations,
        [
          {
            id: "manage-profiles",
            label: "Manage profiles…",
            onPress: onManage,
          },
        ],
        ...pageActions,
      ]}
    />
  );
}
