// @vitest-environment happy-dom
import type { SavedTabs } from "@opensteer/client/host";
import {
  createId,
  createLocalTabId,
  DeviceIdSchema,
  TabSchema,
  type Tab,
  type TabId,
  type TabLayout,
} from "@opensteer/core";
import { TabSyncLocalInputSchema } from "@opensteer/protocol/tabs";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { localTabsFixture } from "./local-tabs.test-support.js";
import { closeOnPhone, openOnPhone, useOwnPage, useTabChrome } from "./local-tabs.js";

/*
 * A phone launched again with only its own copy of the tabs. What can go wrong:
 * - a page kept here does not open without the Home, or loads again when the Home answers;
 * - the Home is told of what was merely shown again;
 * - what was closed or opened before the app was killed is lost, or undoes what was done since.
 */

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
afterEach(() => vi.useRealTimers());

const at = "2026-12-20T12:00:00.000Z";
const layout = (revision: number, ...tabs: readonly { readonly tabId: TabId }[]): TabLayout => ({
  revision,
  items: tabs.map(({ tabId }) => ({ kind: "tab", tabId })),
});

describe.each(["ios", "android"] as const)("on %s", (platform) => {
  async function relaunched(
    what: (row: (title: string, patch?: Partial<Tab>) => Tab) => Partial<SavedTabs>,
  ) {
    let kept: SavedTabs;
    const f = await localTabsFixture(
      false,
      ({ binding, fence }) => {
        const row = (title: string, patch: Partial<Tab> = {}) =>
          TabSchema.parse({
            tabId: createLocalTabId(),
            kind: "page",
            computer: { computerId: fence.runnerId, name: "Phone" },
            state: "open",
            title,
            url: `https://${title}.example/`,
            groupId: null,
            openedBy: "person",
            usedBy: [],
            profile: { profileId: binding.profileId, name: "Saved" },
            generation: 3,
            createdAt: at,
            updatedAt: at,
            ...patch,
          });
        const saved = what(row);
        kept = {
          tabs: [],
          unsent: [],
          closed: [],
          layout: layout(4, ...(saved.tabs ?? [])),
          ...saved,
        };
        return kept;
      },
      platform,
    );
    /** The Home's list lands, its rows and its order apart. */
    const answer = (revision: number, ...tabs: Tab[]) => {
      act(() => {
        f.tabs.replaceRows(tabs, true);
        f.tabs.replaceLayout(layout(revision, ...tabs));
      });
    };
    const settle = () => act(() => vi.advanceTimersByTimeAsync(200));
    const sent = () => f.sync.mock.calls.map(([input]) => TabSyncLocalInputSchema.parse(input));
    const root = createRoot(document.createElement("div"));
    function Shown({ tabId }: { readonly tabId: TabId }) {
      const tab = useTabChrome(f.host, tabId);
      return tab ? <Own tab={tab} /> : null;
    }
    function Own({ tab }: { readonly tab: Tab }) {
      useOwnPage(f.host, tab, true);
      return null;
    }
    const show = ({ tabId }: { readonly tabId: TabId }) =>
      act(async () => root.render(<Shown tabId={tabId} />));
    const end = () => {
      act(() => root.unmount());
      f.detach();
    };
    const runs = ({ tabId }: { readonly tabId: TabId }) => f.native.tabs.has(tabId);
    return { ...f, answer, end, kept: kept!, runs, sent, settle, show };
  }

  it("opens a page kept here with no Home, and never again when the Home answers", async () => {
    const f = await relaunched((row) => ({ tabs: [row("first"), row("last")] }));
    const [first, last] = f.kept.tabs as [Tab, Tab];
    try {
      expect(f.tabs.strip.ordered).toEqual([first.tabId, last.tabId]);
      const create = vi.spyOn(f.native, "createLocalTab");
      await f.show(last);
      expect(create).toHaveBeenCalledOnce();
      expect(create.mock.calls[0]![0]).toMatchObject({ tabId: last.tabId, url: last.url });
      expect(f.manager.getTabPresentation(last.tabId)).not.toBeNull();
      const calls = f.native.calls.length;
      const elsewhere = { ...first, tabId: createLocalTabId(), title: "elsewhere" };
      f.connect(true);
      f.answer(9, { ...last, state: "unavailable", ...offline }, elsewhere);
      await f.settle();
      expect(f.tabs.strip.ordered).toEqual([last.tabId, elsewhere.tabId]);
      expect(create).toHaveBeenCalledOnce();
      expect(f.native.calls.length).toBe(calls);
      expect(f.runs(last)).toBe(true);
      // The one page that runs here is told of, as ever, and nothing else that was shown.
      expect(f.sent().flatMap(({ tabs }) => tabs.map(({ tabId }) => tabId))).toEqual([last.tabId]);
      expect(f.sent().flatMap(({ closedTabIds }) => closedTabIds)).toEqual([]);
    } finally {
      f.end();
    }
  });

  it("closes a page opened from the saved list once the Home's own lacks it", async () => {
    const f = await relaunched((row) => ({ tabs: [row("gone"), row("kept")] }));
    const [gone, kept] = f.kept.tabs as [Tab, Tab];
    try {
      await f.show(gone);
      expect(f.runs(gone)).toBe(true);
      f.connect(true);
      f.answer(9, kept);
      await f.settle();
      expect(f.runs(gone)).toBe(false);
      expect(f.tabs.strip.ordered).toEqual([kept.tabId]);
      expect(f.sent().flatMap(({ closedTabIds }) => closedTabIds)).toEqual([]);
    } finally {
      f.end();
    }
  });

  it("tells the Home nothing of what was merely shown again", async () => {
    const f = await relaunched((row) => ({
      tabs: [
        row("here"),
        row("mac", { computer: { computerId: createId("device"), name: "Mac" } }),
        row("gone"),
      ],
    }));
    try {
      f.connect(true);
      await f.settle();
      f.answer(9, ...f.kept.tabs.slice(0, 2));
      await f.settle();
      f.connect(false);
      f.connect(true);
      await f.settle();
      expect(f.sync).not.toHaveBeenCalled();
      expect(f.kept.tabs.some(f.runs)).toBe(false);
    } finally {
      f.end();
    }
  });

  it("tells it what was closed, opened and moved before a kill, once its list is in", async () => {
    const f = await relaunched((row) => {
      const [closed, moved] = [row("closed"), row("moved")];
      return {
        tabs: [closed, moved],
        closed: [closed.tabId],
        unsent: [
          { tab: row("opened", { generation: undefined }), afterTabId: moved.tabId },
          { tab: { ...moved, title: "Further", url: "https://moved.example/further" } },
        ],
      };
    });
    const [closed, moved] = f.kept.tabs as [Tab, Tab];
    const opened = f.kept.unsent[0]!.tab;
    try {
      expect(f.tabs.strip.ordered).toEqual([moved.tabId, opened.tabId]);
      f.connect(true);
      await f.settle();
      // The Home's list may already say otherwise.
      expect(f.sync).not.toHaveBeenCalled();
      const told = { ...moved, title: "Further", url: "https://moved.example/further" };
      f.sync.mockRejectedValueOnce(new Error("link lost"));
      f.sync.mockResolvedValue({
        tabs: [
          { ...told, updatedAt: "2026-12-21T12:00:00.000Z" },
          { ...opened, generation: 1 },
        ],
        layout: layout(5, moved, opened),
        closeTabIds: [],
      });
      f.answer(4, closed, moved);
      expect(f.tabs.strip.ordered).toEqual([moved.tabId, opened.tabId]);
      expect(f.tabs.get(moved.tabId)?.url).toBe(told.url);
      await f.settle();
      await act(() => vi.advanceTimersByTimeAsync(1_000));
      expect(f.sync).toHaveBeenCalledTimes(2);
      expect(f.sent()[1]).toEqual({
        runnerId: f.manager.runnerId,
        closedTabIds: [closed.tabId],
        tabs: [
          {
            tabId: opened.tabId,
            profileId: f.binding.profileId,
            title: "opened",
            url: "https://opened.example/",
            openerTabId: moved.tabId,
          },
          {
            tabId: moved.tabId,
            profileId: f.binding.profileId,
            title: "Further",
            url: told.url,
            generation: 3,
          },
        ],
      });
      expect(f.tabs.unsent).toEqual({ tabs: [], closed: [] });
      expect(f.tabs.strip.ordered).toEqual([moved.tabId, opened.tabId]);
      // Said once.
      f.answer(5, { ...told }, { ...opened, generation: 1 });
      f.connect(false);
      f.connect(true);
      await f.settle();
      expect(f.sync).toHaveBeenCalledTimes(2);
      expect([moved, opened].some(f.runs)).toBe(false);
    } finally {
      f.end();
    }
  });

  it("never closes a tab again that was opened again elsewhere since", async () => {
    const f = await relaunched((row) => {
      const tab = row("undone");
      return { tabs: [tab], closed: [tab.tabId] };
    });
    const [tab] = f.kept.tabs as [Tab];
    try {
      expect(f.tabs.strip.ordered).toEqual([]);
      f.connect(true);
      f.answer(9, { ...tab, generation: 5 });
      await f.settle();
      expect(f.sync).not.toHaveBeenCalled();
      expect(f.tabs.strip.ordered).toEqual([tab.tabId]);
    } finally {
      f.end();
    }
  });

  it("closes a listed tab of this phone with no Home, whether or not its page runs", async () => {
    const f = await relaunched((row) => ({
      tabs: [
        row("resting"),
        row("mac", { computer: { computerId: createId("device"), name: "Mac" } }),
      ],
    }));
    const [resting, mac] = f.kept.tabs as [Tab, Tab];
    try {
      // Only its own computer closes the other.
      expect(closeOnPhone(f.host, mac.tabId)).toBeNull();
      await closeOnPhone(f.host, resting.tabId);
      expect(f.tabs.strip.ordered).toEqual([mac.tabId]);
      expect(f.tabs.saved().closed).toEqual([resting.tabId]);
      f.connect(true);
      await f.settle();
      expect(f.sent()).toMatchObject([{ tabs: [], closedTabIds: [resting.tabId] }]);
    } finally {
      f.end();
    }
  });

  it("opens, and closes for good, a tab that was itself opened with no Home", async () => {
    const f = await relaunched((row) => ({
      unsent: [{ tab: row("opened", { generation: undefined }) }],
    }));
    const { tab } = f.kept.unsent[0]!;
    try {
      await f.show(tab);
      expect(f.runs(tab)).toBe(true);
      const added = openOnPhone(f.host, {
        kind: "page",
        profileId: f.binding.profileId,
        url: "https://new.example/",
      })!;
      await added.opened;
      expect(f.tabs.strip.ordered).toEqual([tab.tabId, added.tabId]);
      await closeOnPhone(f.host, tab.tabId);
      expect(f.tabs.saved()).toMatchObject({
        tabs: [],
        closed: [],
        unsent: [{ tab: { tabId: added.tabId, url: "https://new.example/" } }],
      });
    } finally {
      f.end();
    }
  });

  it("lets go of a tab the Home never had once its profile is erased here", async () => {
    const f = await relaunched((row) => ({
      unsent: [
        { tab: row("lost", { profile: { profileId: createId("browserProfile"), name: "Gone" } }) },
      ],
    }));
    try {
      expect(f.tabs.strip.ordered).toHaveLength(1);
      f.connect(true);
      f.answer(9);
      await f.settle();
      expect(f.tabs.strip.ordered).toEqual([]);
      expect(f.sync).not.toHaveBeenCalled();
    } finally {
      f.end();
    }
  });

  it("knows its own tabs by its Runner, whatever device the Home says that is", async () => {
    const f = await relaunched((row) => ({ tabs: [row("own")] }));
    const [own] = f.kept.tabs as [Tab];
    try {
      const device = { computerId: DeviceIdSchema.parse(createId("device")), name: "Phone" };
      f.host.getSnapshot().machines.push({
        id: device.computerId,
        name: device.name,
        selfRunnerId: f.manager.runnerId,
      } as never);
      await f.show(own);
      expect(f.runs(own)).toBe(true);
      f.connect(true);
      f.answer(9, { ...own, computer: device });
      await f.settle();
      expect(f.runs(own)).toBe(true);
      expect(f.tabs.strip.ordered).toEqual([own.tabId]);
    } finally {
      f.end();
    }
  });
});

const offline = {
  unavailableCode: "computer-offline",
  unavailableReason: "This computer is offline.",
} as const;
