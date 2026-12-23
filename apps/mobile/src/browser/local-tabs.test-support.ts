import {
  createTabsClient,
  TabStore,
  type DeviceTabs,
  type HostClient,
  type HostSnapshot,
  type SavedTabs,
} from "@opensteer/client/host";
import { DeviceIdSchema, type Tab, type TabId } from "@opensteer/core";
import { vi } from "vitest";
import { setup } from "../phone-browser/manager.test-support.js";
import { bindLocalTabs } from "./local-tabs.js";

/** A page opened here, as `openOnPhone` notes it. */
export const opened = (tabs: DeviceTabs, tab: Tab, afterTabId?: TabId) =>
  tabs.note(tab, {
    url: tab.url,
    title: tab.title,
    generation: 1,
    afterTabId,
  });

type Phone = Awaited<ReturnType<typeof setup>>;

/** `saved`: what this phone kept of the tabs, for a launch that has not reached the Home. */
export async function localTabsFixture(
  online = false,
  saved?: (phone: Phone) => SavedTabs,
  platform?: "ios" | "android",
) {
  const f = await setup(platform);
  await f.disconnect();
  const tabs = new TabStore();
  tabs.useDeviceTabs();
  const layout = { revision: 1, items: [] };
  if (saved) tabs.restoreDeviceTabs(saved(f));
  else tabs.seed({ tabs: [], layout, complete: true });
  const snapshot = {
    deploymentId: f.deploymentId,
    user: { id: "reader" },
    session: "authenticated",
    connection: online ? "connected" : "connecting",
    machines: [],
    browserProfiles: [{ id: f.binding.profileId, name: "Saved", homeRunnerId: f.fence.runnerId }],
    loadedResources: [],
    tabs,
  } as unknown as HostSnapshot;
  const sync = vi.fn<HostClient["syncLocalTabs"]>(async (input) => ({
    tabs: input.tabs.flatMap(({ tabId }) => tabs.get(tabId) ?? []),
    layout: { ...tabs.layout, revision: tabs.layout.revision + 1 },
    closeTabIds: [],
  }));
  /** Reads the Home's list afresh. Here it says again what is held, unless a test answers. */
  const refresh = vi.fn<HostClient["refresh"]>(async () => {});
  const subscribers = new Set<() => void>();
  const host = {
    refresh,
    ...createTabsClient({
      store: tabs,
      dispatch: async (command) => {
        if (command.type !== "tab.syncLocal") throw new Error("Unexpected command");
        const { type, idempotencyKey: _key, ...input } = command;
        return { type, ...(await sync(input)) };
      },
    }),
    getSnapshot: () => snapshot,
    subscribe: (listener: () => void) => {
      subscribers.add(listener);
      return () => subscribers.delete(listener);
    },
  } as unknown as HostClient;
  const connect = (connected: boolean) => {
    snapshot.connection = connected ? "connected" : "connecting";
    for (const listener of subscribers) listener();
  };
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const detach = bindLocalTabs(host, f.deploymentId, f.manager);
  const guest = {
    kind: "page" as const,
    computerId: DeviceIdSchema.parse(f.manager.runnerId),
    guest: true as const,
    url: "https://example.test/",
  };
  return {
    ...f,
    relayConnect: f.connect,
    refresh,
    sync,
    tabs,
    connect,
    host,
    guest,
    detach,
    layout,
  };
}
