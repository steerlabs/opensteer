import { useCallback, useMemo } from "react";
import {
  workspaceBrowsers,
  openInputForIdentity,
  pageOpenTarget,
  parseNavigationInput,
  sameIdentity,
  startPageIndex,
  type HostClient,
  type HostSnapshot,
  type PlaceItem,
  type StartPageProfileChoice,
} from "@opensteer/client/host";
import { useHostSelector } from "@opensteer/client/react";
import { preconnectPage } from "../../media/media-viewer-registry.js";
import { act, popUpFailure } from "../use-action.js";
import { DeviceLabel } from "../computers/device-label.js";
import { browserHere, useBrowserHere, useHereId } from "../computers/here.js";
import { SurfaceSubmenuRow } from "../surface-submenu-row.js";
import { usePopUps } from "../pop-up.js";
import { ProfileAvatar, type BrowserPresentation } from "./identity.js";
import { beginLocalPage } from "./navigation.js";
import { useWorkspace } from "./workspace-context.js";

const selectProfiles = (snapshot: HostSnapshot) => snapshot;
function sameProfiles(left: HostSnapshot, right: HostSnapshot): boolean {
  return (
    left.deploymentId === right.deploymentId &&
    left.browserProfiles === right.browserProfiles &&
    left.browserPlacements === right.browserPlacements &&
    left.connection === right.connection &&
    left.machines === right.machines &&
    left.identityConfig === right.identityConfig
  );
}

function openInAddress(place: PlaceItem) {
  const url = place.tab.url;
  if (!url || !/^https?:\/\//iu.test(url)) return null;
  const parsed = parseNavigationInput(url);
  return parsed.kind === "url" ? parsed.url : null;
}

/**
 * Opens a copy of this exact page in the person's own browser for another
 * identity: the address read from the page now, never its site, never a
 * blank page in its place. The original tab, its history, form, cookies and
 * agent stay where they are.
 */
export function useOpenPageIn(hostClient: HostClient) {
  const { nav } = useWorkspace();
  const hereId = useHereId();
  const popUps = usePopUps();
  return useCallback(
    (place: PlaceItem, profile: StartPageProfileChoice) => {
      const url = openInAddress(place);
      if (!url) {
        popUps.failed("This page’s address can’t be opened in another profile.");
        return;
      }
      const snapshot = hostClient.getSnapshot();
      let target: ReturnType<typeof pageOpenTarget>;
      try {
        target = pageOpenTarget(
          openInputForIdentity(
            snapshot,
            browserHere(snapshot.machines, hereId, snapshot.deploymentId),
            profile.identity,
          ),
          url,
          snapshot.machines,
        );
      } catch (error: unknown) {
        popUpFailure(popUps)(error);
        return;
      }
      const show = nav.beginPlaceOperation();
      const local = beginLocalPage(hostClient, target, hereId);
      if (local) {
        show({ kind: "tab", tabId: local });
        popUps.done(`Opened in ${profile.presentation.name} · the original stays`);
        return;
      }
      const release = preconnectPage(hostClient, target, hereId);
      void act(
        hostClient,
        { label: "open this page", done: "opened", happened: "this page opened" },
        () => workspaceBrowsers(hostClient).forTarget(target).openTab(target),
      )
        .then((tab) => {
          if (!show.standing()) release?.();
          show({ kind: "tab", tabId: tab.tabId });
          popUps.done(`Opened in ${profile.presentation.name} · the original stays`);
        })
        .catch((error: unknown) => {
          release?.();
          popUpFailure(popUps)(error);
        });
    },
    [hereId, hostClient, nav, popUps],
  );
}

/** Every identity a page can be copied into, except the one it already uses. */
export function useOpenInChoices(
  hostClient: HostClient,
  presentation: BrowserPresentation | null,
): readonly StartPageProfileChoice[] {
  const snapshot = useHostSelector(hostClient, selectProfiles, sameProfiles);
  const here = useBrowserHere(snapshot.machines, snapshot.deploymentId);
  return useMemo(() => {
    const identity = presentation?.identity ?? null;
    return startPageIndex({ snapshot, places: [], here }).profiles.filter(
      (profile) => profile.available && (!identity || !sameIdentity(profile.identity, identity)),
    );
  }, [here, presentation, snapshot]);
}

/**
 * "Open this page in… ▸": a row whose submenu flies out beside it on a
 * press, a hover or →, and goes with ← or Esc.
 */
export function OpenInRow({
  disabled,
  hostClient,
  onDone,
  place,
  presentation,
}: {
  readonly disabled: boolean;
  readonly hostClient: HostClient;
  /** The whole menu closes once a choice is made. */
  readonly onDone: () => void;
  readonly place: PlaceItem;
  readonly presentation: BrowserPresentation | null;
}) {
  const choices = useOpenInChoices(hostClient, presentation);
  const openIn = useOpenPageIn(hostClient);
  if (disabled || !choices.length || !openInAddress(place)) return null;
  return (
    <SurfaceSubmenuRow
      icon="external-link"
      label="Open this page in…"
      menuLabel="Open this page in"
    >
      <div className="picker__section">
        {choices.map((profile) => (
          <button
            className="picker__row"
            key={profile.identity.kind === "guest" ? "guest" : profile.identity.profileId}
            onClick={() => {
              onDone();
              openIn(place, profile);
            }}
            role="menuitem"
            type="button"
          >
            <ProfileAvatar identity={profile.presentation} size={18} />
            <span className="picker__label" title={profile.presentation.name}>
              {profile.presentation.name}
            </span>
            {profile.device ? (
              <DeviceLabel className="picker__device" device={profile.device} />
            ) : null}
          </button>
        ))}
      </div>
    </SurfaceSubmenuRow>
  );
}
