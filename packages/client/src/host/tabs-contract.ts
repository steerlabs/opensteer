import type {
  ClosedPosition,
  Tab,
  TabGroup,
  TabGroupId,
  TabId,
  TabLayout,
  TabTarget,
} from "@opensteer/core";
import type {
  TabCloseResult,
  TabGroupUpdateInput,
  TabLocalSyncResult,
  TabOrganizeInput,
  TabOrganizeResult,
  TabRegisterLocalInput,
  TabSyncLocalInput,
  TabViewer,
} from "@opensteer/protocol";
import type { LocalTabInsertOptions, LocalTabPatch } from "./tab-store.js";
export interface TabsClient {
  /** `typed`: the person typed a page's address, which their browsing history ranks. */
  openTab(target: TabTarget, options?: { readonly typed?: boolean }): Promise<Tab>;
  closeTabs(tabIds: TabId[]): Promise<TabCloseResult>;
  reopenTab(tabId?: TabId): Promise<Tab & { readonly reopenAt?: ClosedPosition }>;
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
  /** With expected members, Home refuses the close if the group changed in flight. */
  closeTabGroup(
    groupId: TabGroupId,
    tabIds?: TabId[],
  ): Promise<TabCloseResult & { readonly groupClosed: boolean }>;
  /** Registers one locally-opened device page tab asynchronously into the Host's shared strip. */
  registerLocalTab(input: TabRegisterLocalInput): Promise<TabLocalSyncResult>;
  /** Declaratively syncs this device's local tabs & local closures into the Host's shared strip. */
  syncLocalTabs(
    input: TabSyncLocalInput,
    options?: { readonly signal?: AbortSignal },
  ): Promise<TabLocalSyncResult>;
  /** Projects a locally-opened tab into `TabStore` at 0 ms without mutating Host `layout.revision`. */
  upsertLocalTab(tab: Tab, options?: LocalTabInsertOptions): void;
  /** Patches local tab metadata (title, url, loading, progress, navigationError) at 0 ms. */
  patchLocalTab(tabId: TabId, patch: LocalTabPatch): void;
  /** Immediately removes a locally closed tab from the local strip at 0 ms while Host sync finishes. */
  markLocalClosed(tabId: TabId): void;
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
}
