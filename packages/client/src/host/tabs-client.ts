import { hostedIdentity } from "./hosted-browser-home.js";
import { tabLayoutIds, tabReopenedSince, type Tab, type TabId } from "@opensteer/core";
import type {
  TabCommand,
  TabCommandResult,
  TabSyncLocalInput,
  TabViewer,
} from "@opensteer/protocol";
import type { TabStore } from "./tab-store.js";
import type { TabsClient } from "./tabs-contract.js";

type WithoutKey<T> = T extends unknown ? Omit<T, "idempotencyKey"> : never;
export type TabsCommand = WithoutKey<TabCommand>;
type ResultOf<Type extends TabsCommand["type"]> = Extract<TabCommandResult, { type: Type }>;

export interface TabsClientPort {
  /** Sends one command under the given key; a transport retry reuses that key. */
  dispatch(command: TabCommand, signal?: AbortSignal): Promise<TabCommandResult>;
  readonly store: TabStore;
  /** The page session the Host bound for this device's view of a tab. */
  activated?(tab: Tab, viewer: TabViewer, wake: boolean, source: "open" | "activate"): void;
}

/**
 * Every tab mutation, through `commands.dispatch`. Each answer's layout
 * reaches the shared catalog only if it is newer than the stream, and the
 * public result drops the envelope fields.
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
    const result = await port.dispatch({ ...command, idempotencyKey: key } as TabCommand, signal);
    signal?.throwIfAborted();
    if (result.type !== command.type) throw new Error(`Unexpected ${command.type} result.`);
    return result as ResultOf<Command["type"]>;
  }
  // An open may not name its tab until it answers. Remember conflicting activations
  // only for the lifetime of each pending open, even if the activation already finished.
  const pendingOpens = new Set<Set<TabId>>();
  async function open(command: Extract<TabsCommand, { type: "tab.open" | "tab.reopen" }>) {
    const superseded = new Set<TabId>();
    pendingOpens.add(superseded);
    try {
      const result = await send(command);
      const tab = result.tab as Tab;
      // Home returns the previous descriptor. The frame owns the replacement.
      if (result.type === "tab.reopen" && hostedIdentity(tab.tabId))
        return result.reopenAt ? { ...tab, reopenAt: result.reopenAt } : tab;
      port.store.clearLocalClosed(tab.tabId);
      const current = port.store.applyCommand({ layout: result.layout, tabs: [tab] });
      if (
        current &&
        result.viewer &&
        !superseded.has(tab.tabId) &&
        port.store.get(tab.tabId) === tab
      )
        port.activated?.(tab, result.viewer, false, "open");
      return tab;
    } finally {
      pendingOpens.delete(superseded);
    }
  }
  /** Tells the Home of tabs opened here. It answers for one registered as for many synced. */
  async function report(
    command: Extract<TabsCommand, { type: "tab.registerLocal" | "tab.syncLocal" }>,
    signal?: AbortSignal,
  ) {
    const tabs = command.type === "tab.syncLocal" ? command.tabs : [command];
    const closes: Partial<TabSyncLocalInput> = command.type === "tab.syncLocal" ? command : {};
    const told = new Map(
      tabs.map(({ tabId, generation }) => [tabId, generation ?? port.store.generationOf(tabId)]),
    );
    const { type: _type, ...result } = await send(command, signal);
    port.store.applyLocalSync(
      { ...result, tabs: result.tabs as Tab[] },
      [...(closes.closedTabIds ?? []), ...(closes.closedTabs ?? []).map(({ tabId }) => tabId)],
      told,
    );
    // A Home up to 0.2.186 leaves a pinned tab that let go of its page just before: that is one
    // generation more, though nobody opened it again. It takes the close of that one.
    const listed = new Set(tabLayoutIds(result.layout));
    const left = (closes.closedTabs ?? []).flatMap(({ tabId, generation }) => {
      const now = port.store.generationOf(tabId);
      return listed.has(tabId) && now > generation && !tabReopenedSince(now, generation)
        ? [{ tabId, generation: now }]
        : [];
    });
    if (left.length)
      await report(
        { type: "tab.syncLocal", runnerId: command.runnerId, tabs: [], closedTabs: left },
        signal,
      );
    return result;
  }
  return {
    openTab(target, options) {
      return open({
        type: "tab.open",
        target,
        ...(options?.typed && target.kind === "page" ? { typed: true as const } : {}),
      });
    },
    async closeTabs(tabIds) {
      const { type: _type, layout, ...result } = await send({ type: "tab.close", tabIds });
      port.store.applyCommand({ layout, closed: result.closed });
      return result;
    },
    reopenTab(tabId?: TabId) {
      return open({ type: "tab.reopen", ...(tabId ? { tabId } : {}) });
    },
    async activateTab(tabId, options) {
      for (const superseded of pendingOpens) superseded.add(tabId);
      const request = ++activation;
      activations.set(tabId, request);
      try {
        const result = await send({ type: "tab.activate", tabId }, options?.signal);
        if (activations.get(tabId) === request)
          port.activated?.(result.tab as Tab, result.viewer, options?.wake === true, "activate");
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
    async closeTabGroup(groupId, tabIds) {
      const {
        type: _type,
        layout,
        ...result
      } = await send({
        type: "tab.group.close",
        groupId,
        ...(tabIds ? { tabIds } : {}),
      });
      port.store.applyCommand({ layout, closed: result.closed });
      return result;
    },
    registerLocalTab: (input) => report({ type: "tab.registerLocal", ...input }),
    syncLocalTabs: (input, options) => report({ type: "tab.syncLocal", ...input }, options?.signal),
    upsertLocalTab(tab, options) {
      port.store.upsertLocalTab(tab, options);
    },
    patchLocalTab(tabId, patch) {
      port.store.patchLocalTab(tabId, patch);
    },
    markLocalClosed(tabId) {
      port.store.markLocalClosed(tabId);
    },
  };
}
