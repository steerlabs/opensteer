// @vitest-environment happy-dom
import { TabStore, type HostClient, type HostSnapshot } from "@opensteer/client/host";
import { BrowserProfileIdSchema, DeviceIdSchema, TabIdSchema, type Tab } from "@opensteer/core";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useTabListSpans } from "./use-tabs.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const phone = {
  computerId: DeviceIdSchema.parse("rnr_00000000-0000-4000-8000-000000000001"),
  name: "This phone",
};
const studio = {
  computerId: DeviceIdSchema.parse("rnr_00000000-0000-4000-8000-000000000002"),
  name: "Studio Mac",
};
const workProfile = {
  profileId: BrowserProfileIdSchema.parse("bpr_00000000-0000-4000-8000-000000000001"),
  name: "Work",
};

function makeTab(id: string, patch: Partial<Tab> = {}): Tab {
  const now = "2026-12-13T14:00:00.000Z";
  return {
    tabId: TabIdSchema.parse(id),
    kind: "page",
    computer: phone,
    state: "open",
    title: "Example",
    url: "https://example.test/",
    groupId: null,
    openedBy: "person",
    usedBy: [],
    profile: null,
    createdAt: now,
    updatedAt: now,
    ...patch,
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("useTabListSpans", () => {
  it("subscribes to structure only, skips TabStore.rows snapshots on patchLocalTab, and updates on structural spans", () => {
    const tabs = new TabStore();
    const first = makeTab("tab_one");
    tabs.seed({
      tabs: [first],
      layout: { revision: 1, items: [{ kind: "tab", tabId: first.tabId }] },
      complete: true,
    });
    const hostClient = {
      getSnapshot: () => ({ tabs }) as unknown as HostSnapshot,
    } as unknown as HostClient;

    const rowsGetter = vi.spyOn(TabStore.prototype, "rows", "get");
    const subscribeAll = vi.spyOn(tabs, "subscribe");
    const subscribeStructure = vi.spyOn(tabs, "subscribeStructure");

    let renders = 0;
    let observed: { readonly showComputer: boolean; readonly showProfile: boolean } | null = null;
    function Probe() {
      renders += 1;
      observed = useTabListSpans(hostClient);
      return null;
    }

    const container = document.createElement("div");
    const root = createRoot(container);
    try {
      act(() => {
        root.render(<Probe />);
      });
      expect(observed).toEqual({ showComputer: false, showProfile: false });
      expect(subscribeAll).not.toHaveBeenCalled();
      expect(subscribeStructure).toHaveBeenCalledOnce();
      expect(rowsGetter).not.toHaveBeenCalled();

      const rendersBeforePatches = renders;
      act(() => {
        for (let step = 1; step <= 100; step += 1) {
          tabs.patchLocalTab(first.tabId, {
            title: `Page ${step}`,
            url: `https://example.test/${step}`,
            loading: step < 100,
          });
        }
      });
      expect(renders).toBe(rendersBeforePatches);
      expect(rowsGetter).not.toHaveBeenCalled();

      // Adding a tab with a different profile updates showProfile without reading tabs.rows.
      const second = makeTab("tab_two", { profile: workProfile });
      act(() => {
        tabs.upsertLocalTab(second);
      });
      expect(observed).toEqual({ showComputer: false, showProfile: true });
      expect(rowsGetter).not.toHaveBeenCalled();

      // Adding a tab on another computer updates showComputer without reading tabs.rows.
      const third = makeTab("tab_three", { computer: studio, profile: workProfile });
      act(() => {
        tabs.replaceCurrent({
          tabs: [first, second, third],
          layout: {
            revision: 2,
            items: [
              { kind: "tab", tabId: first.tabId },
              { kind: "tab", tabId: second.tabId },
              { kind: "tab", tabId: third.tabId },
            ],
          },
          complete: true,
        });
      });
      expect(observed).toEqual({ showComputer: true, showProfile: true });
      expect(rowsGetter).not.toHaveBeenCalled();

      // Closing the extra tabs resets spans back to false/false.
      act(() => {
        tabs.markLocalClosed(second.tabId);
        tabs.markLocalClosed(third.tabId);
      });
      expect(observed).toEqual({ showComputer: false, showProfile: false });
      expect(rowsGetter).not.toHaveBeenCalled();
    } finally {
      act(() => root.unmount());
    }
  });
});
