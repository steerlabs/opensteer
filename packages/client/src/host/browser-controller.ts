import type { TabId, TabTarget } from "@opensteer/core";
import type { DesktopBrowserLocalCommand } from "@opensteer/protocol/desktop";
import type {
  BrowserCommand,
  BrowserPlacementSummary,
  BrowserProfileSummary,
  HostClient,
  HostSnapshot,
} from "./client.js";
import { hostSnapshotStore, rawSnapshot } from "./host-snapshot-store.js";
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

/** Consult the destination, including for pickers shown before a tab exists. */
export function browserCapabilities(placement?: BrowserPlacementSummary): BrowserCapabilities {
  switch (placement?.kind) {
    case "runner":
    case undefined:
      return localCapabilities;
  }
}

interface LocalDevice {
  readonly platform: "phone" | "desktop";
  readonly computerId: string;
  readonly runnerId: string;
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
        if (profile?.homeRunnerId !== here.runnerId) return null;
        if (here.platform === "desktop" && profile.purpose === "engine-sign-in") return null;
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
  "closeTabs" | "reopenTab" | "organizeTabs"
> {
  forTab(tabId: string | undefined): BrowserController;
  forTarget(target: TabTarget): BrowserController;
}

const workspaces = new WeakMap<HostClient, WorkspaceBrowsers>();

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
  const controllers = new Map<string | undefined, BrowserController>();
  function forRunner(snapshot: HostSnapshot, runnerId?: string) {
    const placement = runnerId
      ? snapshot.browserPlacements?.find((p) => p.runnerId === runnerId)
      : undefined;
    // Existing runners (including the current pool) and provisional local
    // tabs without a listed placement all use the original viewer path.
    switch (placement?.kind) {
      case "runner":
      case undefined: {
        const existing = controllers.get(runnerId);
        if (existing) return existing;
        const controller = localBrowser(client);
        controllers.set(runnerId, controller);
        return controller;
      }
    }
  }
  const workspace: WorkspaceBrowsers = {
    forTab(tabId) {
      const snapshot = rawSnapshot(client.getSnapshot());
      const row = tabId === undefined ? undefined : snapshot.tabs?.get(tabId as TabId);
      return forRunner(
        snapshot,
        row?.kind === "page" ? computerRunner(snapshot, row.computer.computerId) : undefined,
      );
    },
    forTarget(target) {
      const snapshot = rawSnapshot(client.getSnapshot());
      if (target.kind !== "page") return forRunner(snapshot);
      return forRunner(
        snapshot,
        "profileId" in target
          ? (snapshot.browserProfiles.find((p) => p.id === target.profileId)?.homeRunnerId ??
              undefined)
          : computerRunner(snapshot, target.computerId),
      );
    },
    closeTabs: (...args) => client.closeTabs(...args),
    reopenTab: (...args) => client.reopenTab(...args),
    organizeTabs: (...args) => client.organizeTabs(...args),
  };
  workspaces.set(client, workspace);
  return workspace;
}
