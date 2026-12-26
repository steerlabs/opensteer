import { cloudBrowserMissingWords, unassignedCloudProfileWords } from "../feedback/client-issue.js";
import { machineSelfRunnerId } from "./device-projection.js";
import type { TabId, TabTarget } from "@opensteer/core";
import type { DesktopBrowserLocalCommand } from "@opensteer/protocol/desktop";
import type {
  BrowserCommand,
  BrowserPlacementSummary,
  BrowserProfileSummary,
  HostClient,
  HostedBrowserPlacement,
  HostedMissing,
  HostSnapshot,
} from "./client.js";
import { HostClientRequestError } from "./client.js";
import { hostSnapshotStore, rawSnapshot } from "./host-snapshot-store.js";
import { HostedBrowser, hostedCapabilities } from "./hosted-browser.js";
import { hostedRetryMessage } from "./hosted-browser-frame.js";
import {
  hostedIdentity,
  hostedBrowserHome,
  type HostedBrowserHome,
} from "./hosted-browser-home.js";
import type { TabsClient } from "./tabs-contract.js";

export interface BrowserCapabilities {
  readonly guest: boolean;
  readonly extraProfiles: boolean;
  readonly extensions: boolean;
}

const localCapabilities: BrowserCapabilities = Object.freeze({
  guest: true,
  extraProfiles: true,
  extensions: true,
});

// Room for one more cloud browser is room for one more profile.
const roomyCapabilities: BrowserCapabilities = Object.freeze({
  ...hostedCapabilities,
  extraProfiles: true,
});

/** Consult the destination, including for pickers shown before a tab exists. */
export function browserCapabilities(placement?: BrowserPlacementSummary): BrowserCapabilities {
  if (placement?.hosted) return placement.hostedRoom ? roomyCapabilities : hostedCapabilities;
  switch (placement?.kind) {
    case "runner":
    case undefined:
      return localCapabilities;
  }
}

export interface HostedPlace extends HostedBrowserPlacement {
  readonly missing?: HostedMissing | undefined;
  /** The row it stands in: its computer's. */
  readonly placement: BrowserPlacementSummary;
}
/** Every cloud browser of these computers, a computer's main one first. */
export function hostedPlaces(
  placements: readonly BrowserPlacementSummary[] | undefined,
): readonly HostedPlace[] {
  return (placements ?? []).flatMap((placement) =>
    placement.hosted
      ? [placement.hosted, ...(placement.hostedOthers ?? [])].map((place) => ({
          ...place,
          placement,
        }))
      : [],
  );
}
type BrowserHomes = Partial<
  Pick<HostSnapshot, "identityConfig" | "machines" | "browserPlacements">
>;

/** Earlier Homes also list the main runner's browser permission before a browser is assigned. */
export function cloudWithoutBrowser(snapshot: BrowserHomes) {
  if (snapshot.identityConfig?.homeKind !== "cloud-computer") return null;
  const main = snapshot.machines?.find((machine) => machine.kind === "home");
  const id = main && machineSelfRunnerId(main);
  return id && !snapshot.browserPlacements?.some((p) => p.runnerId === id && p.hosted) ? id : null;
}

export type MissingBrowser = HostedMissing | "unassigned" | "no-browser";

export function missingBrowser(
  snapshot: BrowserHomes,
  profile: BrowserProfileSummary,
  place = hostedPlaces(snapshot.browserPlacements).find((p) => p.profileId === profile.id),
): MissingBrowser | undefined {
  if (place) return place.missing;
  const id = profile.homeRunnerId;
  if (!id) return;
  if (snapshot.browserPlacements?.some((p) => p.runnerId === id && p.hosted)) return "unassigned";
  return cloudWithoutBrowser(snapshot) === id ? "no-browser" : undefined;
}

/** What a page or a profile of such a browser says instead of opening. */
export function hostedMissingWords(missing: MissingBrowser): string {
  if (missing === "no-browser") return cloudBrowserMissingWords;
  if (missing === "unassigned") return unassignedCloudProfileWords;
  return missing === "erased"
    ? "This cloud browser was erased. Delete its profile to remove its tabs."
    : "This cloud browser isn’t available right now.";
}

export interface LocalDevice {
  readonly platform: "phone" | "desktop";
  readonly computerId: string;
  readonly runnerId: string;
  /** Profile IDs whose native store is ready on this device right now. */
  readonly localProfileIds: ReadonlySet<string>;
}
interface NativePresentation {
  readonly surfaceId: string;
  readonly dispatch: (command: DesktopBrowserLocalCommand) => Promise<unknown>;
  readonly onError: (error: unknown) => void;
}
type DeviceHandler = NativePresentation | ((command: BrowserCommand) => boolean);

/**
 * One browser in this workspace. Reads are passive. Only explicit holds may open a
 * viewer, and each caller owns the release it got back. Platform handlers belong
 * to the current presentation and must never be retained across a tab switch.
 */
export interface BrowserController
  extends
    Pick<TabsClient, "openTab" | "activateTab">,
    Pick<
      HostClient,
      | "tabViewer"
      | "retainBrowserViewer"
      | "retainBrowserWatch"
      | "subscribeBrowserWatch"
      | "browserWatchState"
    > {
  readonly capabilities: BrowserCapabilities;
  readonly hosted?: HostedBrowser;
  readonly subscribe: (listener: () => void) => () => void;
  readonly getSnapshot: HostClient["browserViewerSurface"];
  openLocal<T>(
    target: TabTarget,
    here: LocalDevice,
    launch: (profile: BrowserProfileSummary | null) => T,
  ): T | null;
  sendBrowserCommand(
    sessionId: string | undefined,
    command: BrowserCommand,
    device?: DeviceHandler,
  ): boolean;
}

function desktopNavigation(command: BrowserCommand): DesktopBrowserLocalCommand | undefined {
  switch (command.type) {
    case "navigation.go":
      return { type: command.type, url: command.url };
    case "navigation.reload":
      return { type: command.type, ignoreCache: command.ignoreCache };
    case "navigation.goToHistory":
      return { type: command.type, index: command.index };
    case "navigation.back":
    case "navigation.forward":
    case "navigation.stop":
      return { type: command.type };
    default:
      return undefined;
  }
}

function localBrowser(client: HostClient): BrowserController {
  return {
    capabilities: localCapabilities,
    subscribe: hostSnapshotStore(client).subscribe,
    getSnapshot: (...args) => client.browserViewerSurface(...args),
    tabViewer: (id) => client.tabViewer(id),
    openTab: (...args) => client.openTab(...args),
    activateTab: (...args) => client.activateTab(...args),
    retainBrowserViewer: (...args) => client.retainBrowserViewer(...args),
    browserWatchState: (...args) => client.browserWatchState(...args),
    subscribeBrowserWatch: (...args) => client.subscribeBrowserWatch(...args),
    retainBrowserWatch: (...args) => client.retainBrowserWatch(...args),
    openLocal(target, here, launch) {
      if (target.kind !== "page") return null;
      if ("profileId" in target) {
        const profile = client
          .getSnapshot()
          .browserProfiles.find((entry) => entry.id === target.profileId);
        if (profile?.homeRunnerId !== here.runnerId || !here.localProfileIds.has(profile.id))
          return null;
        return launch(profile);
      }
      if (
        !(here.platform === "phone" && target.computerId === here.runnerId) &&
        target.computerId !== here.computerId
      )
        return null;
      return launch(null);
    },
    sendBrowserCommand(sessionId, command, device) {
      // A refusal on the phone is final. Sending again over the wire could
      // apply the same gesture twice or send it to an older document.
      if (typeof device === "function") return device(command);
      if (device && "surfaceId" in command && command.surfaceId === device.surfaceId) {
        const local = desktopNavigation(command);
        if (local) {
          void device.dispatch(local).catch(device.onError);
          return true;
        }
      }
      if (sessionId === undefined) return false;
      client.sendBrowserCommand(sessionId, command);
      return true;
    },
  };
}

/** Mixed batches, order and "last closed" belong to the workspace catalog. */
export interface WorkspaceBrowsers extends Pick<
  TabsClient,
  "closeTabs" | "reopenTab" | "organizeTabs" | "closeTabGroup"
> {
  /** An explicit create, restore or strip command can need a person frame before selection. */
  readonly launching: () => HostedBrowser | null;
  readonly subscribe: (listener: () => void) => () => void;
  signOut(): void;
  forTab(tabId: string | undefined): BrowserController;
  forTarget(target: TabTarget): BrowserController;
}

const workspaces = new WeakMap<HostClient, WorkspaceBrowsers>();

export function releaseWorkspaceBrowsers(client: HostClient) {
  workspaces.get(client)?.signOut();
  workspaces.delete(client);
}

function computerRunner(snapshot: HostSnapshot, computerId: string | undefined) {
  if (!computerId) return undefined;
  return (
    snapshot.machines?.find((machine) => machine.id === computerId)?.selfRunnerId ?? computerId
  );
}

/**
 * A workspace's HostClient is also the lifetime of its controllers. Resolve
 * placement from the current catalog on each selection. Peeking here must not
 * acquire resource leases (e.g. a profiles read for an unrelated app tab).
 */
export function workspaceBrowsers(client: HostClient): WorkspaceBrowsers {
  const held = workspaces.get(client);
  if (held) return held;
  const workspace = createWorkspaceBrowsers(client, hostedBrowserHome(client));
  workspaces.set(client, workspace);
  return workspace;
}

export function createWorkspaceBrowsers(
  client: HostClient,
  home: HostedBrowserHome,
): WorkspaceBrowsers {
  const controllers = new Map<string | undefined, BrowserController>();
  const hosted = new Map<string, BrowserController>();
  const listeners = new Set<() => void>();
  // One browser at a time opens on its own; the others wait in the order they came. Each with how
  // many of its requests need it.
  const launches = new Map<HostedBrowser, { holds: number; unsubscribe: () => void }>();
  let launching: HostedBrowser | null = null;
  function advance() {
    // One that needs the person, offline or failed, or has no room does not keep the next waiting.
    if (launching && launches.size > 1) {
      const { phase } = launching.getSnapshot();
      if (phase === "capacity" || hostedRetryMessage(phase)) launching.cancel();
    }
    const next: HostedBrowser | null = launches.keys().next().value ?? null;
    if (next === launching) return;
    launching = next;
    for (const listener of listeners) listener();
    advance();
  }
  function launch(browser: HostedBrowser) {
    const held = launches.get(browser);
    // On screen already, it needs no turn.
    if (!held && browser.frame.mounted && browser.frame.visible) return () => undefined;
    if (held) held.holds++;
    else launches.set(browser, { holds: 1, unsubscribe: browser.subscribe(advance) });
    advance();
    return () => {
      const entry = launches.get(browser);
      if (!entry || --entry.holds > 0) return;
      launches.delete(browser);
      entry.unsubscribe();
      advance();
    };
  }
  // Browsers this app saw missing. One that had closed for good and is back starts afresh.
  const missing = new Set<string>();
  function forRunner(
    snapshot: HostSnapshot,
    runnerId?: string,
    destination: Omit<HostedPlace, "placement"> | undefined = snapshot.browserPlacements?.find(
      (p) => p.runnerId === runnerId,
    )?.hosted,
  ) {
    if (destination) {
      const { browserId } = destination;
      if (destination.missing) missing.add(browserId);
      const back = !destination.missing && missing.delete(browserId);
      const held = hosted.get(browserId);
      if (held && !(back && held.hosted?.getSnapshot().phase === "closed")) return held;
      const browser = new HostedBrowser(client, destination, home, launch);
      const controller: BrowserController = {
        hosted: browser,
        capabilities: hostedCapabilities,
        subscribe: browser.subscribe,
        getSnapshot: () => undefined,
        tabViewer: () => null,
        openLocal: () => null,
        openTab: async (target, options) => {
          if (
            target.kind !== "page" ||
            !("profileId" in target) ||
            target.profileId !== destination.profileId
          )
            throw new Error("Choose the browser’s profile.");
          return browser.create(target.url, options?.typed);
        },
        sendBrowserCommand: (_session, command) => browser.navigate(command),
        // Hosted frames never manufacture a legacy session or acquire runtime media.
        activateTab: async () => {
          throw new Error("Open this page in its browser.");
        },
        retainBrowserViewer: () => () => undefined,
        retainBrowserWatch: () => () => undefined,
        browserWatchState: () => ({ status: "unavailable", error: null }),
        subscribeBrowserWatch: () => () => undefined,
      };
      hosted.set(destination.browserId, controller);
      return controller;
    }
    const cached = controllers.get(runnerId);
    if (cached) return cached;
    const local = localBrowser(client);
    controllers.set(runnerId, local);
    return local;
  }
  function unconfirmed(tabId: TabId) {
    return {
      tabId,
      error: { code: "close-refused", message: "Couldn’t confirm the tab was closed.", next: null },
    };
  }
  async function closeHosted(ids: TabId[], waitForHome = false) {
    // Only one background placement can occupy the launcher at a time.
    const groups = new Map<HostedBrowser | undefined, TabId[]>();
    for (const id of ids) {
      const browser = workspace.forTab(id).hosted;
      const group = groups.get(browser);
      if (group) group.push(id);
      else groups.set(browser, [id]);
    }
    const closed = new Set<TabId>();
    const gone: TabId[] = [];
    for (const [browser, group] of groups) {
      if (!browser) continue;
      const results = await Promise.allSettled(group.map((id) => browser.close(id, waitForHome)));
      results.forEach((result, i) => {
        if (result.status === "fulfilled") closed.add(group[i]!);
        else if (browser.lacks(group[i]!)) gone.push(group[i]!);
      });
    }
    // The browser no longer has these pages, so only the Home can take them off the list. It asks
    // the browser itself first.
    if (gone.length)
      for (const id of (await client.closeTabs(gone).catch(() => null))?.closed ?? [])
        closed.add(id);
    return closed;
  }
  const workspace: WorkspaceBrowsers = {
    launching: () => launching,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    signOut() {
      for (const controller of hosted.values()) controller.hosted?.signOut();
      hosted.clear();
    },
    forTab(tabId) {
      const snapshot = rawSnapshot(client.getSnapshot());
      const binding = hostedIdentity(tabId);
      if (binding) {
        const place = hostedPlaces(snapshot.browserPlacements).find(
          (p) => p.browserId === binding.browserId,
        );
        // Never in another browser of that computer instead.
        return place ? forRunner(snapshot, place.placement.runnerId, place) : forRunner(snapshot);
      }
      const row = tabId === undefined ? undefined : snapshot.tabs?.get(tabId as TabId);
      return forRunner(
        snapshot,
        row?.kind === "page" ? computerRunner(snapshot, row.computer.computerId) : undefined,
      );
    },
    forTarget(target) {
      const snapshot = rawSnapshot(client.getSnapshot());
      if (target.kind !== "page") return forRunner(snapshot);
      // A computer without a profile means its main browser, which stands first.
      const place = hostedPlaces(snapshot.browserPlacements).find((p) =>
        "profileId" in target
          ? p.profileId === target.profileId
          : p.computerId === target.computerId,
      );
      if (place) return forRunner(snapshot, place.placement.runnerId, place);
      return forRunner(
        snapshot,
        "profileId" in target
          ? (snapshot.browserProfiles.find((p) => p.id === target.profileId)?.homeRunnerId ??
              undefined)
          : computerRunner(snapshot, target.computerId),
      );
    },
    closeTabs(ids) {
      if (!ids.some((id) => hostedIdentity(id))) return client.closeTabs(ids);
      // Once the guest has gone there is no unload to confirm. The Home
      // checks that the tab still has no binding before accepting this close.
      const rows = client.getSnapshot().tabs;
      const local = ids.filter((id) => !hostedIdentity(id) || rows.get(id)?.state === "asleep");
      const result = local.length
        ? client.closeTabs(local)
        : Promise.resolve({ closed: [] as TabId[], failed: [] });
      const live = ids.filter((id) => !local.includes(id));
      return Promise.all([result, closeHosted(live)]).then(([normal, remote]) => ({
        closed: ids.filter((id) => normal.closed.includes(id) || remote.has(id)),
        failed: [...normal.failed, ...live.filter((id) => !remote.has(id)).map(unconfirmed)],
      }));
    },
    async closeTabGroup(groupId) {
      const tabs = client.getSnapshot().tabs;
      const group = tabs.layout.items.find(
        (item) => item.kind === "group" && item.group.groupId === groupId,
      );
      if (group?.kind !== "group" || !group.group.tabIds.some((id) => hostedIdentity(id)))
        return client.closeTabGroup(groupId);
      const members = group.group.tabIds;
      const live = members.filter((id) => hostedIdentity(id) && tabs.get(id)?.state !== "asleep");
      const closed = await closeHosted(live, true);
      // Even an empty group survives an individual close for Undo. Let Home
      // finish the group, without authorizing any tabs that joined meanwhile.
      const remaining = members.filter((id) => !closed.has(id));
      try {
        const result = await client.closeTabGroup(groupId, remaining);
        for (const id of result.closed) closed.add(id);
        return {
          groupClosed: result.groupClosed,
          closed: members.filter((id) => closed.has(id)),
          failed: result.failed.map((failure) =>
            live.includes(failure.tabId) ? unconfirmed(failure.tabId) : failure,
          ),
        };
      } catch (error) {
        if (!(error instanceof HostClientRequestError && error.code === "conflict")) throw error;
        return {
          groupClosed: false,
          closed: [...closed],
          failed: remaining.map((tabId) => ({
            tabId,
            error: {
              code: "conflict",
              message: "The group changed. Check its tabs and try again.",
              next: null,
            },
          })),
        };
      }
    },
    async reopenTab(...args) {
      const tab = await client.reopenTab(...args);
      if (!hostedIdentity(tab.tabId)) return tab;
      const browser = workspace.forTab(tab.tabId).hosted;
      if (!browser || !tab.url) throw new Error("This browser isn’t available.");
      return browser.create(tab.url, false, tab);
    },
    organizeTabs(input) {
      const result = client.organizeTabs(input);
      if (!input.tabIds.some((id) => hostedIdentity(id))) return result;
      return result.then((answer) => {
        const affected = new Set<HostedBrowser>();
        for (const tabId of input.tabIds) {
          const browser = hostedIdentity(tabId) && workspace.forTab(tabId).hosted;
          if (browser) affected.add(browser);
        }
        for (const browser of affected) browser.reorder(input.tabIds);
        return answer;
      });
    },
  };
  return workspace;
}
