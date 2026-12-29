import type {
  BrowserProfileId,
  BrowserSessionId,
  ComputerAppIdentity,
  ComputerViewTarget,
  RunnerId,
  DeviceId,
  Tab,
  TabGroup,
  TabHolder,
  TabGroupId,
  TabId,
  TabLayout,
  TabTarget,
  TabUnavailableCode,
  UserId,
  WindowId,
  WorkOwner,
} from "@opensteer/core";
import type { DatabaseSchema, TabDatabase, TabRecord, TabWrite } from "@opensteer/database";
import type {
  ComputerView,
  TabBootstrap,
  TabCloseResult,
  TabCommand,
  TabCommandResult,
  TabGroupUpdateInput,
  TabListInput,
  TabListResult,
  TabLocalSyncResult,
  TabOrganizeInput,
  TabOrganizeResult,
  TabRegisterLocalInput,
  TabSyncLocalInput,
  TabViewer,
} from "@opensteer/protocol";
import type { PageAgentBinding } from "@opensteer/protocol/browser-agent";
import type { Transaction } from "kysely";
import type { RunToolScope } from "../agents/run-tool-tokens.js";

import type { ConnectionCaller } from "../mcp/agent-caller.js";
export type { PageAgentBinding } from "@opensteer/protocol/browser-agent";
import type { CdpAuthority } from "../browser/standard-cdp-tickets.js";
/** A binding's work in a browser: a task's Run, or a connected agent's open work. */
export type BrowserBindingTabActor = {
  kind: "browser-binding";
  authority: CdpAuthority;
  owner: WorkOwner;
  signal?: AbortSignal;
};
export type TabActor = (
  | BrowserBindingTabActor
  | { kind: "person"; ownerId: UserId; engineSignIn?: true }
  | { kind: "run"; claims: RunToolScope }
  | { kind: "connection"; caller: ConnectionCaller }
) & { agentActivity?: import("@opensteer/database").AgentTabActivity };
export interface TabServicePort {
  connectionTab(
    actor: Extract<TabActor, { kind: "connection" | "browser-binding" }>,
    tabId: TabId,
  ): Promise<Pick<TabRecord, "kind" | "profileId" | "generation" | "openedBy">>;
  list(
    actor: TabActor,
    input: TabListInput,
    mayNameComputer?: (deviceId: DeviceId) => boolean,
    select?: (tab: Tab) => boolean,
  ): Promise<TabListResult>;
  open(actor: TabActor, target: TabTarget, key: string): Promise<{ tab: Tab }>;
  close(
    actor: TabActor,
    tabIds: TabId[],
    key: string,
    expectedGeneration?: number,
  ): Promise<TabCloseResult>;
  reopen(
    actor: TabActor,
    tabId: TabId | undefined,
    key: string,
  ): Promise<{ tab: Tab; layout: TabLayout }>;
  activate(ownerId: UserId, tabId: TabId, key: string): Promise<{ tab: Tab; viewer: TabViewer }>;
  organize(actor: TabActor, input: TabOrganizeInput, key: string): Promise<TabOrganizeResult>;
  updateGroup(
    actor: TabActor,
    input: TabGroupUpdateInput,
    key: string,
  ): Promise<{ group: TabGroup }>;
  deleteGroup(actor: TabActor, groupId: TabGroupId, key: string): Promise<{ layout: TabLayout }>;
  closeGroup(
    actor: TabActor,
    groupId: TabGroupId,
    key: string,
    readmit?: unknown,
    only?: readonly TabId[],
  ): Promise<TabCloseResult & { groupClosed: boolean; layout: TabLayout }>;
  registerLocal?(
    ownerId: UserId,
    input: TabRegisterLocalInput,
    key: string,
  ): Promise<TabLocalSyncResult>;
  syncLocal?(ownerId: UserId, input: TabSyncLocalInput, key: string): Promise<TabLocalSyncResult>;
  /** A tab command as the person by id, or as an agent's actor after the command door. */
  executeCommand(by: UserId | TabActor, command: TabCommand): Promise<TabCommandResult>;
  get(ownerId: UserId, tabId: TabId): Promise<Tab>;
  bootstrap(ownerId: UserId, maxBytes: number): Promise<TabBootstrap>;
  requireOpenPage(claims: RunToolScope, tabId: TabId): Promise<PageAgentBinding>;
  authorizeBind(claims: RunToolScope, tabId: TabId): Promise<void>;
  /** The tab, if this agent may show it to the person and it can be shown. */
  authorizeShow(actor: TabActor, tabId: TabId): Promise<Tab>;
  pluginsChanged(pluginIds: readonly string[]): void;
}
export interface PluginTabPort {
  /** A plugin's page as its tab shows it, `off` while the person has it Off; null with no page. */
  page(
    ownerId: UserId,
    pluginId: string,
    database?: TabDatabase,
  ): Promise<{
    readonly name: string;
    readonly state: "open" | "off" | "stopped" | "failed" | "offline";
  } | null>;
  /** `page` of every plugin asked about, null included. */
  pages(
    ownerId: UserId,
    pluginIds: readonly string[],
    database?: TabDatabase,
  ): Promise<ReadonlyMap<string, Awaited<ReturnType<PluginTabPort["page"]>>>>;
}
export interface PageTabsPort {
  /** A hosted browser can be reached even while its computer is offline. */
  hosted?(row: TabRecord): boolean;
  open(
    actor: TabActor,
    target: Extract<TabTarget, { kind: "page" }>,
    key: string,
    typed?: boolean,
    onRollback?: (rollback: () => void) => void,
  ): Promise<TabWrite>;
  /** A generation-checked row may be reused for the session it was just checked against. */
  admitted?(row: TabWrite | TabRecord, sessionId?: BrowserSessionId): Promise<void>;
  states?(
    ownerId: UserId,
    rows: TabRecord[],
    database: TabDatabase,
    profiles?: ReadonlyMap<BrowserProfileId, { archivedAt: Date | null }>,
  ): Promise<Map<TabId, NativeTabTargetState>>;
  state(ownerId: UserId, row: TabRecord, database: TabDatabase): Promise<NativeTabTargetState>;
  activate(
    ownerId: UserId,
    row: TabRecord,
    key: string,
  ): Promise<Extract<TabViewer, { kind: "page" }>>;
  bind(claims: RunToolScope, row: TabRecord): Promise<PageAgentBinding>;
  bindBrowserScript?(actor: BrowserBindingTabActor, row: TabRecord): Promise<PageAgentBinding>;
  hasHostedPages?(): boolean;
  /**
   * Confirm the physical close outside the tab transaction. For a person it closes nothing: it
   * only confirms that the browser no longer has the page.
   */
  confirmHostedClose?(actor: TabActor, row: TabRecord): Promise<void>;
  closeViewers(ownerId: UserId, row: TabRecord, closePage?: boolean): Promise<void>;
  /**
   * The person closed this page tab: work using its page learns that cause when the page ends
   * under it (said, never acted on: the close itself is `closeViewers`).
   */
  personClosed?(row: TabRecord): void;
}
export interface AppTabPort {
  // Uses the existing personal transaction; no native or process I/O.
  removeTabs(tx: Transaction<DatabaseSchema>, pluginId: string): Promise<TabId[]>;
}
export type NativeTabTargetState = (
  | { state: "open" | "asleep" }
  | { state: "unavailable"; unavailableCode: TabUnavailableCode; unavailableReason: string }
) & { usedBy: TabHolder[] };
export interface ResolvedTabWindow {
  windowId: WindowId;
  app: ComputerAppIdentity;
  appName: string;
  bundleId: string;
  title: string;
}
export type NativeTargetAcquired = {
  ownerId: UserId;
  runClaims: RunToolScope;
  computerId: RunnerId;
  key: string;
  membershipRevision: number;
} & ({ kind: "window"; windowId: WindowId } | { kind: "phone" });
export type NativeTargetAcquiredHandler = (target: NativeTargetAcquired) => Promise<TabId>;
export type DeviceNativeTargetAcquired = {
  ownerId: UserId;
  runClaims: RunToolScope;
  computerId: DeviceId;
  key: string;
  membershipRevision: number;
} & ({ kind: "window"; windowId: WindowId } | { kind: "phone" });
export interface DeviceNativeTabTargetsPort {
  phoneState(
    ownerId: UserId,
    deviceId: DeviceId,
    database?: TabDatabase,
  ): Promise<NativeTabTargetState>;
  openOwnerView(
    ownerId: UserId,
    input: {
      tabId: TabId;
      tabGeneration: number;
      computerId: DeviceId;
      target: ComputerViewTarget;
    },
    key: string,
  ): Promise<ComputerView>;
}
export interface NativeTabTargetsPort {
  resolveWindow(
    ownerId: UserId,
    computerId: RunnerId,
    target: { windowId: WindowId } | { bundleId: string },
  ): Promise<ResolvedTabWindow>;
  windowState(
    ownerId: UserId,
    computerId: RunnerId,
    windowId: WindowId,
    app?: ComputerAppIdentity | null,
    database?: TabDatabase,
  ): Promise<NativeTabTargetState>;
  windowStates?(
    ownerId: UserId,
    windows: readonly {
      readonly tabId: TabId;
      readonly computerId: RunnerId;
      readonly windowId: WindowId;
      readonly app?: ComputerAppIdentity | null | undefined;
    }[],
    database?: TabDatabase,
  ): Promise<Map<TabId, NativeTabTargetState>>;
  phoneState(
    ownerId: UserId,
    computerId: RunnerId,
    database?: TabDatabase,
  ): Promise<NativeTabTargetState>;
  openOwnerView(
    ownerId: UserId,
    input: {
      tabId: TabId;
      tabGeneration: number;
      computerId: RunnerId;
      target: ComputerViewTarget;
    },
    key: string,
  ): Promise<ComputerView>;
  closeOwnerViews(ownerId: UserId, tabId: TabId, tabGeneration: number): Promise<void>;
  onTargetAcquired(
    handler: NativeTargetAcquiredHandler,
    capture?: (ownerId: UserId) => Promise<number>,
  ): () => void;
}
