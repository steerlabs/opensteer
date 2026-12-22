import type { NativeOAuthManager } from "@opensteer/client/auth";
import { usesHostNativeOAuth, type PrivateFilesystem } from "@opensteer/client/connections";
import {
  BrowserProfileIdSchema,
  DeploymentIdSchema,
  HostInstanceIdSchema,
  TabIdSchema,
  UserIdSchema,
  type TabId,
} from "@opensteer/core";
import { isRecord } from "@opensteer/shared/isRecord";
import { MutationQueue } from "@opensteer/shared/mutationQueue";
import type { InitialState } from "@react-navigation/native";
import { z } from "zod";
import { openerOf } from "./browser/popup-openers.js";
import { paramsTabId, resumableProfile, tabRoute, type TabRoute } from "./browser/surface-route.js";
import type { MobileSelection } from "./client/mobile-client.js";
import { homePlaceState, isTabsGrid, type StackView } from "./navigation-places.js";
import { presentedFrom } from "./navigation-presentations.js";
import { deploymentRoot, deploymentsRoot } from "./navigation-state.js";

// A single launch preference. The Host owns the tabs, their history and which pages still exist.
// No URL, typed text, transient navigation parameters or viewer state belongs in this file.
const BrowserReturn = z.strictObject({
  schemaVersion: z.literal(1),
  deploymentId: DeploymentIdSchema,
  hostInstanceId: HostInstanceIdSchema,
  loginId: z.string().min(1).max(256).nullable(),
  page: z
    .strictObject({
      tabId: TabIdSchema,
      userId: UserIdSchema,
      profileId: BrowserProfileIdSchema,
    })
    .nullable(),
});
type BrowserReturn = z.infer<typeof BrowserReturn>;

/** A Home with its own sign-in can change readers independently of the Opensteer account. */
export function browserLoginId(
  selection: MobileSelection,
  oauth: Pick<NativeOAuthManager, "accountViewLoginId" | "hostViewLoginId">,
): string | null {
  const { connection } = selection;
  return (
    (connection?.source.kind === "manual" && usesHostNativeOAuth(connection)
      ? oauth.hostViewLoginId(connection)
      : oauth.accountViewLoginId()) ?? null
  );
}

function scope(selection: MobileSelection, loginId: string | null) {
  const { connection, deploymentId, row } = selection;
  if (
    !connection ||
    deploymentId === null ||
    row?.signedOut ||
    row?.signIn ||
    connection.authority.document.deploymentId !== deploymentId ||
    (connection.source.kind === "account" && loginId === null)
  )
    return null;
  return {
    deploymentId,
    hostInstanceId: connection.authority.document.hostInstanceId,
    loginId,
  };
}

type Scope = NonNullable<ReturnType<typeof scope>>;

function matches(saved: BrowserReturn | null | undefined, current: Scope): saved is BrowserReturn {
  return (
    saved?.deploymentId === current.deploymentId &&
    saved.loginId === current.loginId &&
    saved.hostInstanceId === current.hostInstanceId
  );
}

// Follow pages back to their grid. A choice made in a sheet replaces a page in
// place, so it starts a browser session even when Back still leads to a task.
function openedFromTabs(state: StackView, index: number, deploymentId: string | null): boolean {
  for (let i = index; i >= 0; i--) {
    const route = state.routes[i];
    if (route?.name !== "WorkspaceBrowser") return isTabsGrid(route);
    const params = route.params;
    if (
      isRecord(params) &&
      params["deploymentId"] === deploymentId &&
      params["selectedFromTabs"] === true
    )
      return true;
  }
  return false;
}

// Only an explicit visit to a grid starts browser navigation. A task's own grid and
// the tab sheet count too, but a page opened directly from a conversation does not.
function browserTarget(
  state: StackView,
  deploymentId: string | null,
): "ignore" | "task" | "grid" | { tabId: TabId } {
  const home = state.routes[0];
  // Selection and navigation can change in different commits.
  if (
    home?.name !== "Home" ||
    !isRecord(home.params) ||
    home.params["deploymentId"] !== deploymentId
  )
    return "ignore";
  const presented = presentedFrom(state);
  if (state.routes[presented]?.name === "BrowserTabs") return "grid";
  const index = presented < 0 ? state.index : presented - 1;
  const route = state.routes[index];
  if (!openedFromTabs(state, index, deploymentId)) return isTabsGrid(home) ? "grid" : "task";
  // Keep only the front page, never the chain underneath it.
  const params = route?.params;
  if (
    route?.name !== "WorkspaceBrowser" ||
    !isRecord(params) ||
    params["deploymentId"] !== deploymentId
  )
    return "grid";
  if (params["resume"] !== undefined) return "ignore";
  const tabId = paramsTabId(params);
  return tabId ? { tabId } : "grid";
}

export class BrowserResume {
  #stopWaiting: (() => void) | undefined;
  readonly #storage = new MutationQueue();
  // Undefined until the first read or choice. Clearing during startup is a choice too.
  #latest: { saved: BrowserReturn | null; encoded: string | null } | undefined;
  #settled = Promise.resolve();

  constructor(
    private readonly files: PrivateFilesystem,
    private readonly path: string,
  ) {}

  load(): Promise<void> {
    return this.#storage.run(async () => {
      try {
        const bytes = await this.files.readFile(this.path, 4096);
        if (this.#latest) return;
        const saved =
          bytes === null ? null : BrowserReturn.parse(JSON.parse(new TextDecoder().decode(bytes)));
        this.#latest = { saved, encoded: saved && JSON.stringify(saved) };
      } catch {
        // A malformed or unreadable preference cannot prevent startup.
      }
    });
  }

  /** Only the fallback for an ordinary cold launch. Explicit destinations own their stack. */
  initialState(
    selection: MobileSelection,
    loginId: string | null,
    receivedDestination = false,
  ): InitialState {
    const { deploymentId } = selection;
    if (deploymentId === null) return deploymentsRoot();
    const current = scope(selection, loginId);
    const saved = this.#latest?.saved;
    if (receivedDestination || !current || !matches(saved, current))
      return deploymentRoot(deploymentId);
    const home = { name: "Home", params: { deploymentId }, state: homePlaceState("Tabs") };
    if (!saved.page) return { index: 0, routes: [home] };
    const { tabId, ...resume } = saved.page;
    const params: TabRoute = { ...tabRoute(deploymentId, tabId), resume };
    return { index: 1, routes: [home, { name: "WorkspaceBrowser", params }] };
  }

  record(state: StackView, selection: MobileSelection, loginId: string | null): Promise<void> {
    this.stopWaiting();
    const target = browserTarget(state, selection.deploymentId);
    if (target === "ignore") return Promise.resolve();
    const current = scope(selection, loginId);
    if (!current || target === "task") return this.clear();
    const grid = { schemaVersion: 1 as const, ...current, page: null };
    const { hostClient } = selection;
    // A popup never comes back without the page that opened it.
    if (target === "grid" || (hostClient && openerOf(hostClient, target.tabId) !== null))
      return this.#save(grid);

    const { tabId } = target;
    // A navigation event can precede authentication or the tab's first publication.
    // Observe only that gap. Neither event should navigate or revive an old choice.
    const resolve = (): Promise<void> | undefined => {
      const host = hostClient?.getSnapshot();
      if (host?.session !== "authenticated" || !host.user) return;
      const tab = host.tabs.get(tabId);
      if (!tab) return;
      this.stopWaiting();
      const profileId = resumableProfile(tab);
      const page = profileId ? { tabId, userId: host.user.id, profileId } : null;
      return this.#save({ ...grid, page });
    };
    const resolved = resolve();
    if (resolved) return resolved;
    if (hostClient) {
      const check = () => {
        // A publisher may already have copied its listeners before a navigation change.
        if (this.#stopWaiting === stop) void resolve();
      };
      const detachHost = hostClient.subscribe(check);
      const detachTab = hostClient.getSnapshot().tabs.subscribeTab(tabId, check);
      const stop = () => {
        detachHost();
        detachTab();
      };
      this.#stopWaiting = stop;
    }
    const saved = this.#latest?.saved;
    return matches(saved, current) && saved.page?.tabId === tabId
      ? this.#settled
      : this.#save(grid);
  }

  stopWaiting(): void {
    this.#stopWaiting?.();
    this.#stopWaiting = undefined;
  }

  clear(): Promise<void> {
    this.stopWaiting();
    return this.#save(null);
  }

  #save(saved: BrowserReturn | null): Promise<void> {
    const encoded = saved && JSON.stringify(saved);
    if (encoded === this.#latest?.encoded) return this.#settled;
    // Compare identity inside the queue. Tabs → task → Tabs is a new choice even
    // when it has the same bytes as a write that is still in flight.
    const choice = { saved, encoded };
    this.#latest = choice;
    this.#settled = this.#storage
      .run(async () => {
        if (this.#latest !== choice) return;
        if (encoded === null) await this.files.removeFile(this.path);
        else await this.files.writeFileAtomic(this.path, encoded);
      })
      .catch(() => {
        // Navigation always succeeds. Allow a later observation to retry a refused write.
        if (this.#latest === choice) this.#latest = undefined;
      });
    return this.#settled;
  }
}
