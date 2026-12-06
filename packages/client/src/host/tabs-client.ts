import type {
  App,
  AppApiGrantAccess,
  AppHostedEnvPatch,
  AppId,
  AppUiSlot,
  AppVersionSummary,
  Tab,
  TabId,
  UiSurfaceBinding,
} from "@opensteer/core";
import type {
  AppCommand,
  AppCommandResult,
  AppHostedLogsResult,
  TabCommand,
  TabCommandResult,
  TabViewer,
} from "@opensteer/protocol";
import type { TabStore } from "./tab-store.js";
import type { TabsClient } from "./tabs-contract.js";

type WithoutKey<T> = T extends unknown ? Omit<T, "idempotencyKey"> : never;
export type TabsCommand = WithoutKey<TabCommand | AppCommand>;
type ResultOf<Type extends TabsCommand["type"]> = Extract<
  TabCommandResult | AppCommandResult,
  { type: Type }
>;

export interface TabsClientPort {
  /** Sends one command under the given key; a transport retry reuses that key. */
  dispatch(
    command: TabCommand | AppCommand,
    signal?: AbortSignal,
  ): Promise<TabCommandResult | AppCommandResult>;
  listApps(query?: string): Promise<App[]>;
  getApp(appId: AppId): Promise<App>;
  listAppVersions?(appId: AppId): Promise<AppVersionSummary[]>;
  grantAppApiAccess?(appId: AppId, version: number, access: AppApiGrantAccess): Promise<App>;
  revokeAppApiAccess?(appId: AppId, version?: number): Promise<App>;
  rollbackApp?(appId: AppId, version: number): Promise<App>;
  listUiSurfaces?(): Promise<UiSurfaceBinding[]>;
  bindUiSurface?(slot: AppUiSlot, appId: AppId): Promise<UiSurfaceBinding[]>;
  resetUiSurface?(slot: AppUiSlot): Promise<UiSurfaceBinding[]>;
  getHostedAppLogs?(appId: AppId): Promise<AppHostedLogsResult>;
  readonly store: TabStore;
  /** The page session the Host bound for this device's view of a tab. */
  activated?(tab: Tab, viewer: TabViewer, wake: boolean): void;
}

/**
 * Every tab and app mutation, through `commands.dispatch`. Each answer's
 * layout reaches the shared catalog only if it is newer than the stream, and
 * the public result drops the envelope fields.
 */
export function createTabsClient(port: TabsClientPort): TabsClient {
  // Each tab's newest activation: an older answer arriving after it binds nothing.
  const activations = new Map<TabId, number>();
  let activation = 0;
  async function send<Command extends TabsCommand>(
    command: Command,
    signal?: AbortSignal,
  ): Promise<ResultOf<Command["type"]>> {
    const key = `${command.type}:${globalThis.crypto.randomUUID()}`;
    signal?.throwIfAborted();
    const result = await port.dispatch(
      { ...command, idempotencyKey: key } as TabCommand | AppCommand,
      signal,
    );
    signal?.throwIfAborted();
    if (result.type !== command.type) throw new Error(`Unexpected ${command.type} result.`);
    return result as ResultOf<Command["type"]>;
  }
  return {
    async openTab(target, options) {
      const result = await send({
        type: "tab.open",
        target,
        ...(options?.typed && target.kind === "page" ? { typed: true as const } : {}),
      });
      port.store.applyCommand({ layout: result.layout, tabs: [result.tab as Tab] });
      return result.tab as Tab;
    },
    async closeTabs(tabIds) {
      const { type: _type, layout, ...result } = await send({ type: "tab.close", tabIds });
      port.store.applyCommand({ layout });
      return result;
    },
    async reopenTab(tabId?: TabId) {
      const result = await send({ type: "tab.reopen", ...(tabId ? { tabId } : {}) });
      port.store.applyCommand({ layout: result.layout, tabs: [result.tab as Tab] });
      return result.tab as Tab;
    },
    async activateTab(tabId, options) {
      const request = ++activation;
      activations.set(tabId, request);
      try {
        const result = await send({ type: "tab.activate", tabId }, options?.signal);
        if (activations.get(tabId) === request)
          port.activated?.(result.tab as Tab, result.viewer, options?.wake === true);
        options?.answered?.(result.tab as Tab);
        return result.viewer;
      } finally {
        if (activations.get(tabId) === request) activations.delete(tabId);
      }
    },
    async organizeTabs(input) {
      const result = await send({ type: "tab.organize", ...input });
      port.store.applyCommand({ layout: result.layout, tabs: result.tabs as Tab[] });
      const groups = result.layout.items.flatMap((item) =>
        item.kind === "group" ? [item.group] : [],
      );
      return { tabs: result.tabs, groups };
    },
    async updateTabGroup(input) {
      const result = await send({ type: "tab.group.update", ...input });
      port.store.applyCommand({ layout: result.layout });
      return result.group;
    },
    async deleteTabGroup(groupId) {
      const result = await send({ type: "tab.group.delete", groupId });
      port.store.applyCommand({ layout: result.layout });
    },
    async closeTabGroup(groupId) {
      const { type: _type, layout, ...result } = await send({ type: "tab.group.close", groupId });
      port.store.applyCommand({ layout });
      return result;
    },
    listApps: (query?: string) => port.listApps(query),
    getApp: (appId: AppId) => port.getApp(appId),
    async renameApp(appId: AppId, name: string) {
      return (await send({ type: "app.rename", appId, name })).app as App;
    },
    async startApp(appId: AppId) {
      return (await send({ type: "app.start", appId })).app as App;
    },
    async stopApp(appId: AppId) {
      return (await send({ type: "app.stop", appId })).app as App;
    },
    async deleteApp(appId: AppId) {
      await send({ type: "app.delete", appId });
    },
    async shareApp(appId: AppId, input?: { readonly expiresAt?: string }) {
      return (
        await send({
          type: "app.access.grant",
          appId,
          kind: "link",
          ...(input?.expiresAt ? { expiresAt: input.expiresAt } : {}),
        })
      ).accessId;
    },
    async unshareApp(appId: AppId, accessId?: string) {
      return (await send({ type: "app.access.revoke", appId, ...(accessId ? { accessId } : {}) }))
        .revoked;
    },
    ...(port.listAppVersions
      ? { listAppVersions: (appId: AppId) => port.listAppVersions!(appId) }
      : {}),
    ...(port.grantAppApiAccess
      ? {
          grantAppApiAccess: (appId: AppId, version: number, access: AppApiGrantAccess) =>
            port.grantAppApiAccess!(appId, version, access),
        }
      : {}),
    ...(port.revokeAppApiAccess
      ? {
          revokeAppApiAccess: (appId: AppId, version?: number) =>
            port.revokeAppApiAccess!(appId, version),
        }
      : {}),
    ...(port.rollbackApp
      ? { rollbackApp: (appId: AppId, version: number) => port.rollbackApp!(appId, version) }
      : {}),
    ...(port.listUiSurfaces ? { listUiSurfaces: () => port.listUiSurfaces!() } : {}),
    ...(port.bindUiSurface
      ? { bindUiSurface: (slot: AppUiSlot, appId: AppId) => port.bindUiSurface!(slot, appId) }
      : {}),
    ...(port.resetUiSurface
      ? { resetUiSurface: (slot: AppUiSlot) => port.resetUiSurface!(slot) }
      : {}),
    async deployHostedApp(
      appId: AppId,
      input?: { readonly persistentData?: boolean; readonly env?: AppHostedEnvPatch },
    ) {
      return (
        await send({
          type: "app.host.deploy",
          appId,
          ...(input?.persistentData !== undefined ? { persistentData: input.persistentData } : {}),
          ...(input?.env !== undefined ? { env: input.env } : {}),
        })
      ).app as App;
    },
    async cancelHostedApp(appId: AppId, input?: { readonly removeIfNeverLive?: boolean }) {
      return (
        await send({
          type: "app.host.cancel",
          appId,
          ...(input?.removeIfNeverLive !== undefined
            ? { removeIfNeverLive: input.removeIfNeverLive }
            : {}),
        })
      ).app as App;
    },
    async removeHostedApp(appId: AppId) {
      return (await send({ type: "app.host.remove", appId })).app as App;
    },
    getHostedAppLogs: (appId: AppId) => {
      if (!port.getHostedAppLogs) {
        return Promise.reject(new Error("Hosted app logs are unavailable on this client."));
      }
      return port.getHostedAppLogs(appId);
    },
  };
}
