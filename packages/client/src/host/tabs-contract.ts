import type {
  App,
  AppApiGrantAccess,
  AppHostedEnvPatch,
  AppId,
  AppUiSlot,
  AppVersionSummary,
  Tab,
  TabGroup,
  TabGroupId,
  TabId,
  TabLayout,
  TabTarget,
  UiSurfaceBinding,
} from "@opensteer/core";
import type {
  AppHostedLogsResult,
  TabCloseResult,
  TabGroupUpdateInput,
  TabOrganizeInput,
  TabOrganizeResult,
  TabViewer,
} from "@opensteer/protocol";
export interface TabsClient {
  /** `typed`: the person typed a page's address, which their browsing history ranks. */
  openTab(target: TabTarget, options?: { readonly typed?: boolean }): Promise<Tab>;
  closeTabs(tabIds: TabId[]): Promise<TabCloseResult>;
  reopenTab(tabId?: TabId): Promise<Tab>;
  /**
   * Opens or wakes this device's viewer. `wake` is the person's explicit Open:
   * only it arms a phone's one-shot screen wake; selection restore, renewal
   * and reconnect never do.
   */
  activateTab(
    tabId: TabId,
    options?: {
      readonly wake?: boolean;
      readonly signal?: AbortSignal;
      /** V8: the tab as the Home read it after this activation, before the viewer is returned. */
      readonly answered?: (tab: Tab) => void;
    },
  ): Promise<TabViewer>;
  organizeTabs(input: TabOrganizeInput): Promise<TabOrganizeResult>;
  updateTabGroup(input: TabGroupUpdateInput): Promise<TabGroup>;
  deleteTabGroup(groupId: TabGroupId): Promise<void>;
  /** The Home closes the group's members as they are then, and the group once none is left. */
  closeTabGroup(groupId: TabGroupId): Promise<TabCloseResult & { readonly groupClosed: boolean }>;
  listApps(query?: string): Promise<App[]>;
  /** One app, as an app tab reads its origin chat. */
  getApp(appId: AppId): Promise<App>;
  renameApp(appId: AppId, name: string): Promise<App>;
  startApp(appId: AppId): Promise<App>;
  stopApp(appId: AppId): Promise<App>;
  deleteApp(appId: AppId): Promise<void>;
  /**
   * Anyone with the link may open this page app; answers the new entry's id. Its link is read
   * with the app (`getApp`, `listApps`), never from a command's answer.
   */
  shareApp(appId: AppId, input?: { readonly expiresAt?: string }): Promise<string>;
  /** Ends one entry of the app's access list, or every one (the app is private again). */
  unshareApp(appId: AppId, accessId?: string): Promise<number>;
  /** Lists published versions of an app, newest first. */
  listAppVersions?(appId: AppId): Promise<AppVersionSummary[]>;
  /** Grants Read or Read & work Opensteer API access to a static app version. */
  grantAppApiAccess?(appId: AppId, version: number, access: AppApiGrantAccess): Promise<App>;
  /** Revokes Opensteer API access for one version or every version of an app. */
  revokeAppApiAccess?(appId: AppId, version?: number): Promise<App>;
  /** Switches a static app's active version to an earlier static version. */
  rollbackApp?(appId: AppId, version: number): Promise<App>;
  /** Lists the owner's active custom UI surface bindings (e.g. home, sidebar). */
  listUiSurfaces?(): Promise<UiSurfaceBinding[]>;
  /** Binds a static app to a UI surface slot (`home` or `sidebar`). */
  bindUiSurface?(slot: AppUiSlot, appId: AppId): Promise<UiSurfaceBinding[]>;
  /** Resets a UI surface slot back to Opensteer's default UI. */
  resetUiSurface?(slot: AppUiSlot): Promise<UiSurfaceBinding[]>;
  /**
   * Starts publishing an app (static HTML/bundle or server) to Opensteer's cloud. Answers at once
   * with the deploy record; for server apps `hosted.operation` follows it to completion.
   */
  deployHostedApp(
    appId: AppId,
    input?: { readonly persistentData?: boolean; readonly env?: AppHostedEnvPatch },
  ): Promise<App>;
  /** Cancels an in-flight cloud publish (and removes the cloud record if nothing ever went live). */
  cancelHostedApp(appId: AppId, input?: { readonly removeIfNeverLive?: boolean }): Promise<App>;
  /** Removes an app's hosted cloud deployment, volume, and hosted share links. */
  removeHostedApp(appId: AppId): Promise<App>;
  /** Reads recent runtime logs for a cloud-hosted server app. */
  getHostedAppLogs(appId: AppId): Promise<AppHostedLogsResult>;
}
export interface TabsReadModel {
  readonly rows: ReadonlyMap<TabId, Tab>;
  readonly layout: TabLayout;
  readonly complete: boolean;
  readonly syncing: boolean;
  get(tabId: TabId): Tab | undefined;
  subscribe(listener: () => void): () => void;
  subscribeTab(tabId: TabId, listener: () => void): () => void;
}
export interface TabsHostSnapshot {
  readonly tabs: TabsReadModel;
  readonly appsRevision: number;
}
