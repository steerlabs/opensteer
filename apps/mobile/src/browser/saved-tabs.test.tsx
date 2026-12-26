// @vitest-environment happy-dom
import { SavedTabsSchema, type SavedTabs } from "@opensteer/client/host";
import {
  createId,
  createLocalTabId,
  DeviceIdSchema,
  TabSchema,
  type BrowserProfileId,
  type Tab,
  type TabId,
  type TabLayout,
} from "@opensteer/core";
import { TabSyncLocalInputSchema, type TabSyncLocalInput } from "@opensteer/protocol/tabs";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { localTabsFixture, opened } from "./local-tabs.test-support.js";
import {
  bindLocalTabs,
  closeOnPhone,
  openOnPhone,
  useOwnPage,
  useTabChrome,
} from "./local-tabs.js";

/*
 * A phone with and without its Home, and killed in between. What can go wrong:
 * - a page kept here does not open without the Home, or loads again when the Home answers;
 * - the Home is told of what was merely shown again;
 * - what was done here is lost, or undoes what was done elsewhere since.
 */

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
afterEach(() => vi.useRealTimers());

const a = "https://page.example/a";
const b = "https://page.example/b";
const c = "https://page.example/c";

type Row = Tab & { readonly closed?: boolean };

/** The Home as its tab store treats a phone's report (`syncLocal`), and as the Mac changes it. */
class Home {
  rows = new Map<TabId, Row>();
  #revision = 1;
  #clock = 0;

  put(tab: Partial<Row> & Pick<Row, "tabId">) {
    const at = new Date(Date.UTC(2026, 11, 20) + ++this.#clock).toISOString();
    const held = this.rows.get(tab.tabId);
    this.rows.set(tab.tabId, {
      kind: "page",
      title: "",
      groupId: null,
      state: "open",
      openedBy: "person",
      usedBy: [],
      generation: 1,
      createdAt: at,
      ...held,
      ...tab,
      updatedAt: at,
    } as Row);
    if (!held || held.generation !== this.rows.get(tab.tabId)?.generation) this.#revision++;
  }
  close(tabId: TabId) {
    const { generation = 1, ...tab } = this.rows.get(tabId)!;
    this.put({ ...tab, generation: generation + 1, closed: true });
  }
  /** On the Mac: closed, then opened again, there gone on to another address. */
  reopen(tabId: TabId, url: string) {
    this.close(tabId);
    const { generation = 1, ...tab } = this.rows.get(tabId)!;
    this.put({ ...tab, generation: generation + 1, closed: false, url });
  }
  open(): Tab[] {
    return [...this.rows.values()].flatMap(({ closed, ...tab }) => (closed ? [] : [tab as Tab]));
  }
  layout(): TabLayout {
    return {
      revision: this.#revision,
      items: this.open().map(({ tabId }) => ({ kind: "tab", tabId })),
    };
  }
  sync(input: TabSyncLocalInput, computer: Tab["computer"], profiles: ReadonlySet<string>) {
    const { closedTabIds = [], closedTabs = [], tabs } = TabSyncLocalInputSchema.parse(input);
    for (const { tabId, generation } of closedTabs) {
      const row = this.rows.get(tabId);
      if (row && !row.closed && row.generation! <= generation) this.close(tabId);
    }
    for (const id of closedTabIds)
      if (this.rows.has(id) && !this.rows.get(id)!.closed) this.close(id);
    const closeTabIds: TabId[] = [];
    for (const { generation, profileId, tabId, title, url } of tabs) {
      const held = this.rows.get(tabId);
      if (held?.closed || (profileId && !profiles.has(profileId))) closeTabIds.push(tabId);
      else if (!held || generation === undefined || held.generation! <= generation)
        this.put({
          tabId,
          title,
          url,
          computer,
          profile: profileId === null ? null : { profileId, name: "Saved" },
          closed: false,
        });
    }
    const synced = new Set(tabs.map(({ tabId }) => tabId));
    return {
      tabs: this.open().filter(({ tabId }) => synced.has(tabId)),
      layout: this.layout(),
      closeTabIds,
    };
  }
}

describe.each(["ios", "android"] as const)("on %s", (platform) => {
  /** The app started, from what an earlier run saved if there was one, not yet at its Home. */
  async function launch(home: Home, before?: { saved: SavedTabs; profileId: BrowserProfileId }) {
    const f = await localTabsFixture(
      false,
      ({ binding }) => {
        // As the file keeps it. Each run of the fixture names its one profile anew.
        const text = JSON.stringify(
          before?.saved ?? { tabs: [], layout: { revision: 0, items: [] }, records: [] },
        );
        const { profileId } = binding;
        if (before)
          for (const [id, tab] of home.rows)
            if (tab.profile?.profileId === before.profileId)
              home.rows.set(id, { ...tab, profile: { ...tab.profile, profileId } });
        return SavedTabsSchema.parse(
          JSON.parse(before ? text.replaceAll(before.profileId, profileId) : text),
        );
      },
      platform,
    );
    const { profileId } = f.binding;
    const phone = { computerId: DeviceIdSchema.parse(f.manager.runnerId), name: "Phone" };
    f.host.getSnapshot().tabCloseGenerationAvailable = true;
    const profiles = new Set<string>([profileId]);
    f.refresh.mockImplementation(async () => {
      f.tabs.replaceRows(home.open(), true);
      f.tabs.replaceLayout(home.layout());
    });
    f.sync.mockImplementation(async (input) => home.sync(input, phone, profiles));
    const root = createRoot(document.createElement("div"));
    function Shown({ tabId }: { readonly tabId: TabId }) {
      const tab = useTabChrome(f.host, tabId);
      return tab ? <Own tab={tab} /> : null;
    }
    function Own({ tab }: { readonly tab: Tab }) {
      useOwnPage(f.host, tab, true);
      return null;
    }
    return {
      ...f,
      phone,
      profiles,
      settle: () => act(() => vi.advanceTimersByTimeAsync(300)),
      connect: (connected: boolean) => act(() => f.connect(connected)),
      show: (tabId: TabId) => act(async () => root.render(<Shown tabId={tabId} />)),
      runs: (tabId: TabId) => f.native.tabs.has(tabId),
      told: () => f.sync.mock.calls.map(([input]) => TabSyncLocalInputSchema.parse(input)),
      /** A page opened by the person in this phone's own profile. */
      async open(url: string) {
        const target = { kind: "page" as const, profileId, url };
        const { opened, tabId } = openOnPhone(f.host, target)!;
        await opened;
        await this.go(tabId, url);
        return tabId;
      },
      /** The page here committed to another address. */
      async go(tabId: TabId, url: string) {
        const page = f.native.tabs.get(tabId)!;
        page.metadata = {
          ...page.metadata,
          revision: page.metadata.revision + 1,
          loading: false,
          pendingUrl: null,
          title: url,
          url,
        };
        await act(() =>
          f.native.emit({
            type: "tabChanged",
            epoch: f.native.epoch,
            sessionId: page.sessionId,
            tabId,
            generation: page.metadata.generation,
            metadata: page.metadata,
          }),
        );
      },
      saved: () => ({ profileId, saved: structuredClone(f.tabs.deviceTabs!.saved()!) }),
      end() {
        act(() => root.unmount());
        f.detach();
      },
    };
  }
  type Phone = Awaited<ReturnType<typeof launch>>;

  /** A phone that opened a page at `a`, told its Home, and lost it. */
  async function used(home: Home) {
    const phone = await launch(home);
    phone.connect(true);
    const tabId = await phone.open(a);
    await phone.settle();
    expect(home.rows.get(tabId)).toMatchObject({ url: a, generation: 1 });
    expect(phone.tabs.deviceTabs!.records.get(tabId)).toMatchObject({
      closed: false,
      at: home.layout().revision,
    });
    phone.connect(false);
    return { phone, tabId };
  }
  /** Killed with what was last saved, or this earlier save, and started again. */
  async function killed(phone: Phone, home: Home, save = phone.saved()) {
    phone.end();
    return launch(home, save);
  }
  async function answered(phone: Phone) {
    phone.connect(true);
    await phone.settle();
    await act(() => phone.host.refresh());
    await phone.settle();
  }

  it("opens a saved first generation once and releases it when the Home reports generation three", async () => {
    const home = new Home();
    const first = await launch(home);
    const tabId = await first.open(a);
    const save = first.saved();
    await answered(first);
    home.reopen(tabId, c);
    const next = await killed(first, home, save);
    const create = vi.spyOn(next.native, "createLocalTab");
    await next.show(tabId);
    expect(next.runs(tabId)).toBe(true);
    const shown = next.tabs.get(tabId);
    next.connect(true);
    await next.settle();
    expect(home.rows.get(tabId)).toMatchObject({ generation: 3, url: c });
    expect(next.tabs.get(tabId)).toMatchObject({ generation: 3, url: c });
    expect(next.tabs.deviceTabs!.records.get(tabId)).toMatchObject({
      closed: false,
      tab: expect.objectContaining({ generation: 3, url: c }),
    });
    expect(shown?.generation).toBe(1);
    expect(next.told()[0]?.tabs[0]?.generation).toBe(1);
    // The old page ends. Keeping this tab selected shows the replacement once.
    await next.settle();
    expect(create.mock.calls.map(([entry]) => entry.url)).toEqual([a, c]);
    expect(home.rows.get(tabId)).toMatchObject({ generation: 3, url: c });
    next.end();
  });

  it.each(["closed", "moved"] as const)(
    "a late reply cannot acknowledge a newer %s entry",
    async (change) => {
      const home = new Home();
      const { phone, tabId } = await used(home);
      const gate = Promise.withResolvers<void>();
      phone.sync.mockImplementationOnce(async (input) => {
        const result = home.sync(input, phone.phone, phone.profiles);
        await gate.promise;
        return result;
      });
      if (change === "closed") await closeOnPhone(phone.host, tabId);
      else await phone.go(tabId, b);
      phone.connect(true);
      await phone.settle();
      phone.connect(false);
      home.put({ tabId, closed: false, generation: 3, url: c });
      phone.connect(true);
      await act(() => phone.host.refresh());
      await phone.settle();
      if (change === "closed") await closeOnPhone(phone.host, tabId);
      else {
        await phone.show(tabId);
        await phone.go(tabId, a);
      }
      const pending = phone.tabs.deviceTabs!.records.get(tabId);
      expect(pending?.closed).toBe(change === "closed");
      gate.resolve();
      await act(() => vi.advanceTimersByTimeAsync(0));
      expect(phone.tabs.deviceTabs!.records.get(tabId)).toBe(pending);
      const saved = phone.saved();
      await phone.settle();
      expect(home.rows.get(tabId)).toMatchObject(
        change === "closed" ? { closed: true } : { url: a, generation: 3 },
      );
      if (change === "closed") expect(phone.tabs.deviceTabs!.records.has(tabId)).toBe(false);
      else
        expect(phone.tabs.deviceTabs!.records.get(tabId)).toMatchObject({
          closed: false,
          at: home.layout().revision,
        });
      const next = await killed(phone, home, saved);
      expect(next.tabs.get(tabId)?.url).toBe(change === "closed" ? undefined : a);
      await answered(next);
      expect(next.tabs.get(tabId)?.url).toBe(change === "closed" ? undefined : a);
      expect(pending?.tab.generation).toBe(3);
      next.end();
    },
  );

  it("saves no Guest identity, title, or address when the page moves during registration", async () => {
    const home = new Home();
    const phone = await launch(home);
    const gate = Promise.withResolvers<void>();
    phone.sync.mockImplementationOnce(async (input) => {
      const result = home.sync(input, phone.phone, phone.profiles);
      await gate.promise;
      return result;
    });
    const { tabId, opened } = openOnPhone(phone.host, {
      ...phone.guest,
      url: "https://guest.example/start",
    })!;
    const check = () => {
      const record = JSON.stringify(phone.saved().saved);
      expect(record).not.toContain(tabId);
      expect(record).not.toContain("guest.example");
    };
    check();
    await opened;
    check();
    phone.connect(true);
    await phone.settle();
    check();
    await phone.go(tabId, "https://guest.example/private?key=secret");
    check();
    gate.resolve();
    await act(() => vi.advanceTimersByTimeAsync(0));
    check();
    await phone.settle();
    check();
    expect(phone.runs(tabId)).toBe(true);
    phone.end();
  });

  it("queues a pin that ends during connection and drops it on a newer generation", async () => {
    const home = new Home();
    const { phone, tabId } = await used(home);
    const pinned: TabLayout = {
      revision: home.layout().revision,
      items: [{ kind: "tab", tabId, pinned: true }],
    };
    phone.tabs.replaceCurrent({ tabs: home.open(), layout: pinned, complete: true });
    phone.sync.mockClear();
    phone.connect(true);
    const { metadata, sessionId } = phone.native.tabs.get(tabId)!;
    phone.native.tabs.delete(tabId);
    await phone.native.emit({
      type: "closed",
      epoch: phone.native.epoch,
      sessionId,
      tabId,
      generation: metadata.generation,
    });
    const pending = phone.tabs.deviceTabs!.records.get(tabId);
    home.reopen(tabId, c);
    await act(() => phone.host.refresh());
    await phone.settle();
    expect(phone.told().some((input) => input.tabs.some((tab) => tab.generation === 1))).toBe(
      false,
    );
    expect(pending?.tab.generation).toBe(1);
    expect(phone.tabs.deviceTabs!.records.get(tabId)?.tab).toMatchObject({ generation: 3, url: c });
    expect(phone.tabs.get(tabId)?.url).toBe(c);
    phone.end();
  });

  it.each(["close", "open"] as const)(
    "rebuilds the second batch of 501 actions after a concurrent %s",
    async (action) => {
      const home = new Home();
      const { phone, tabId } = await used(home);
      const row = phone.tabs.get(tabId)!;
      const ids = Array.from({ length: 501 }, () => createLocalTabId());
      const last = ids.at(-1)!;
      if (action === "close") {
        for (const id of ids) home.put({ ...row, tabId: id });
        await act(() => phone.host.refresh());
        for (const id of ids) phone.tabs.updateDeviceTabs((d) => d.close(phone.tabs.get(id)!));
      } else {
        for (const id of ids) phone.tabs.updateDeviceTabs((d) => opened(d, { ...row, tabId: id }));
      }
      phone.sync.mockClear();
      const gate = Promise.withResolvers<void>();
      phone.sync.mockImplementationOnce(async (input) => {
        const answer = home.sync(input, phone.phone, phone.profiles);
        await gate.promise;
        return answer;
      });
      phone.connect(true);
      await phone.settle();
      const first = phone.told()[0]!;
      expect(
        action === "close" ? (first.closedTabs ?? first.closedTabIds) : first.tabs,
      ).toHaveLength(500);
      if (action === "close") {
        home.reopen(last, c);
        await act(() => phone.host.refresh());
      } else await closeOnPhone(phone.host, last);
      gate.resolve();
      await phone.settle();
      expect(
        phone
          .told()
          .slice(1)
          .some((input) =>
            action === "close"
              ? input.closedTabs?.some((tab) => tab.tabId === last) ||
                input.closedTabIds?.includes(last)
              : input.tabs.some((tab) => tab.tabId === last),
          ),
      ).toBe(false);
      if (action === "close")
        expect(home.rows.get(last)).toMatchObject({ generation: 3, url: c, closed: false });
      else expect(home.rows.has(last)).toBe(false);
      expect([...phone.tabs.deviceTabs!.records.values()].filter((r) => r.closed)).toEqual([]);
      phone.end();
    },
  );

  it.each([false, true])(
    "keeps a tab closed here, then closed and opened again on the Mac (killed: %s)",
    async (kill) => {
      const home = new Home();
      let { phone, tabId } = await used(home);
      await closeOnPhone(phone.host, tabId);
      expect(phone.tabs.strip.ordered).toEqual([]);
      if (kill) phone = await killed(phone, home);
      expect(phone.tabs.strip.ordered).toEqual([]);
      home.reopen(tabId, c);
      phone.sync.mockClear();
      await answered(phone);
      // Up to one further than it was closed at, which is not yet the one opened again.
      expect(phone.told()[0]?.closedTabs).toEqual([{ tabId, generation: 2 }]);
      expect(home.rows.get(tabId)).toMatchObject({ closed: false, url: c });
      expect(phone.tabs.strip.ordered).toEqual([tabId]);
      expect(phone.tabs.deviceTabs!.records.get(tabId)).toMatchObject({
        closed: false,
        tab: expect.objectContaining({ generation: 3, url: c }),
      });
      phone.end();
    },
  );

  it.each([false, true])("closes a tab closed here with no Home (killed: %s)", async (kill) => {
    const home = new Home();
    let { phone, tabId } = await used(home);
    await closeOnPhone(phone.host, tabId);
    if (kill) phone = await killed(phone, home);
    await answered(phone);
    expect(home.rows.get(tabId)?.closed).toBe(true);
    expect(phone.tabs.deviceTabs!.records.size).toBe(0);
    expect(phone.tabs.strip.ordered).toEqual([]);
    phone.end();
  });

  it("closes a Guest tab closed with no Home, though the app was killed since", async () => {
    const home = new Home();
    const phone = await launch(home);
    phone.connect(true);
    const url = "https://guest.example/private";
    const { tabId, opened } = openOnPhone(phone.host, { ...phone.guest, url })!;
    await opened;
    await phone.settle();
    expect(home.rows.get(tabId)).toMatchObject({ url, profile: null });
    phone.connect(false);
    await closeOnPhone(phone.host, tabId);
    const save = phone.saved();
    // Of a Guest's tab only its end is saved.
    expect(save.saved.records).toEqual([{ closed: true, tab: { tabId, generation: 1 } }]);
    expect(JSON.stringify(save.saved)).not.toContain("guest.example");
    const next = await killed(phone, home, save);
    await answered(next);
    expect(home.rows.get(tabId)?.closed).toBe(true);
    expect(next.tabs.strip.ordered).toEqual([]);
    expect(next.saved().saved.records).toEqual([]);
    next.end();
  });

  it("saves an answered move before the first list arrives, even at the same layout revision", async () => {
    const home = new Home();
    const { phone, tabId } = await used(home);
    await phone.go(tabId, b);
    const next = await killed(phone, home);
    await answered(next);
    expect(home.rows.get(tabId)?.url).toBe(b);
    expect(next.tabs.deviceTabs!.records.get(tabId)).toMatchObject({
      closed: false,
      at: home.layout().revision,
      tab: expect.objectContaining({ url: b }),
    });
    const last = await killed(next, home);
    expect(last.tabs.get(tabId)?.url).toBe(b);
    last.end();
  });

  it("keeps answered changes through a kill while another computer's row is still missing", async () => {
    const home = new Home();
    const { phone, tabId } = await used(home);
    const moved = await phone.open(a);
    await answered(phone);
    phone.connect(false);
    await closeOnPhone(phone.host, tabId);
    await phone.go(moved, b);
    const added = await phone.open(c);
    const elsewhere = createLocalTabId();
    home.put({ tabId: elsewhere, url: c, computer: phone.phone, profile: null });
    const next = await killed(phone, home);
    next.connect(true);
    await next.settle();
    expect(home.open().map((tab) => tab.tabId)).toEqual([moved, elsewhere, added]);
    const save = next.saved();
    // Where a tab at rest is counts as news once the Home's list says otherwise.
    await act(() => next.host.refresh());
    await next.settle();
    expect(next.told()).toHaveLength(2);
    expect(next.tabs.deviceTabs!.records.has(tabId)).toBe(false);
    expect(home.rows.get(moved)?.url).toBe(b);
    const last = await killed(next, home, save);
    expect(last.tabs.strip.ordered).toEqual([moved, added]);
    expect(last.tabs.get(moved)?.url).toBe(b);
    await answered(last);
    expect(home.rows.get(moved)?.url).toBe(b);
    expect(last.tabs.deviceTabs!.records.has(tabId)).toBe(false);
    last.end();
  });

  it("tells where a tab went with no Home, though the app was killed since", async () => {
    const home = new Home();
    const { phone, tabId } = await used(home);
    await phone.go(tabId, b);
    const next = await killed(phone, home);
    expect(next.tabs.get(tabId)?.url).toBe(b);
    await answered(next);
    expect(home.rows.get(tabId)).toMatchObject({ generation: 1, title: b, url: b });
    expect(next.tabs.deviceTabs!.records.get(tabId)).toMatchObject({
      closed: false,
      at: home.layout().revision,
    });
    expect(next.runs(tabId)).toBe(false);
    next.end();
  });

  it.each([false, true])(
    "leaves a tab where the Mac opened it again, whatever it did here (killed: %s)",
    async (kill) => {
      const home = new Home();
      let { phone, tabId } = await used(home);
      await phone.go(tabId, b);
      if (kill) phone = await killed(phone, home);
      home.reopen(tabId, c);
      await answered(phone);
      expect(home.rows.get(tabId)).toMatchObject({ generation: 3, url: c });
      // The page here was of the tab that is gone. Shown again, it opens where the tab is now.
      expect(phone.runs(tabId)).toBe(false);
      expect(phone.tabs.get(tabId)?.url).toBe(c);
      await phone.show(tabId);
      expect(phone.runs(tabId)).toBe(true);
      await phone.go(tabId, b);
      await phone.settle();
      expect(home.rows.get(tabId)).toMatchObject({ generation: 3, url: b });
      phone.end();
    },
  );

  it.each(["moved", "closed"] as const)(
    "a tab opened here whose answer was lost, then %s, then the app killed",
    async (then) => {
      const home = new Home();
      const phone = await launch(home);
      phone.connect(true);
      phone.sync.mockImplementationOnce(async (input) => {
        home.sync(input, phone.phone, phone.profiles);
        throw new Error("The answer was lost.");
      });
      const tabId = await phone.open(a);
      await act(() => vi.advanceTimersByTimeAsync(100));
      expect(home.rows.get(tabId)?.url).toBe(a);
      phone.connect(false);
      if (then === "moved") await phone.go(tabId, b);
      else await closeOnPhone(phone.host, tabId);
      const next = await killed(phone, home);
      expect(next.tabs.strip.ordered).toEqual(then === "moved" ? [tabId] : []);
      await answered(next);
      expect(home.rows.get(tabId)).toMatchObject(
        then === "moved" ? { closed: false, generation: 1, url: b } : { closed: true },
      );
      if (then === "closed") expect(next.tabs.deviceTabs!.records.size).toBe(0);
      else
        expect(next.tabs.deviceTabs!.records.get(tabId)).toMatchObject({
          closed: false,
          at: home.layout().revision,
        });
      expect(next.tabs.strip.ordered).toEqual(then === "moved" ? [tabId] : []);
      next.end();
    },
  );

  it("closes a tab for good that was closed while the Home was still taking it in", async () => {
    const home = new Home();
    const phone = await launch(home);
    phone.connect(true);
    const taking = Promise.withResolvers<void>();
    phone.sync.mockImplementationOnce(async (input) => {
      await taking.promise;
      return home.sync(input, phone.phone, phone.profiles);
    });
    const tabId = await phone.open(a);
    await phone.settle();
    await closeOnPhone(phone.host, tabId);
    // A list read meanwhile does not have it, which says nothing yet.
    home.put({ tabId: createLocalTabId(), url: c, computer: phone.phone, profile: null });
    await act(() => phone.host.refresh());
    taking.resolve();
    await phone.settle();
    await phone.settle();
    expect(home.rows.get(tabId)?.closed).toBe(true);
    expect(phone.tabs.get(tabId)).toBeUndefined();
    phone.end();
  });

  it.each(["moved", "opened"] as const)(
    "keeps the phone’s last saved address within a generation (%s)",
    async (first) => {
      const home = new Home();
      const phone = await launch(home);
      if (first === "moved") phone.connect(true);
      const tabId = await phone.open(a);
      await phone.settle();
      phone.connect(false);
      if (first === "moved") await phone.go(tabId, b);
      const save = phone.saved();
      expect(save.saved.records).toMatchObject([
        { closed: false, ...(first === "moved" ? { at: expect.any(Number) } : {}) },
      ]);
      await answered(phone);
      await phone.go(tabId, c);
      await phone.settle();
      expect(home.rows.get(tabId)?.url).toBe(c);
      const next = await killed(phone, home, save);
      await answered(next);
      expect(home.rows.get(tabId)?.url).toBe(first === "moved" ? b : a);
      expect(next.tabs.get(tabId)?.url).toBe(first === "moved" ? b : a);
      expect(next.tabs.deviceTabs!.records.get(tabId)).toMatchObject({
        closed: false,
        at: home.layout().revision,
      });
      next.end();
    },
  );

  it.each([c, a])("tells where a page went while its last move was being sent: %s", async (to) => {
    const home = new Home();
    const { phone, tabId } = await used(home);
    phone.connect(true);
    await phone.settle();
    const sending = Promise.withResolvers<void>();
    phone.sync.mockImplementationOnce(async (input) => {
      await sending.promise;
      return home.sync(input, phone.phone, phone.profiles);
    });
    await phone.go(tabId, b);
    await phone.settle();
    await phone.go(tabId, to);
    expect(phone.tabs.deviceTabs!.records.get(tabId)).toMatchObject({ tab: { url: to } });
    sending.resolve();
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(phone.tabs.deviceTabs!.records.get(tabId)).toMatchObject({ tab: { url: to } });
    await phone.settle();
    expect(home.rows.get(tabId)?.url).toBe(to);
    expect(phone.tabs.deviceTabs!.records.get(tabId)).toMatchObject({
      closed: false,
      at: home.layout().revision,
    });
    phone.end();
  });

  it("sends the phone’s address without requesting a list first", async () => {
    const home = new Home();
    const { phone, tabId } = await used(home);
    await phone.go(tabId, b);
    phone.connect(true);
    await phone.settle();
    expect(phone.refresh).not.toHaveBeenCalled();
    expect(home.rows.get(tabId)?.url).toBe(b);
    phone.end();
  });

  it("sends all moves together even when the Home no longer has one profile", async () => {
    const home = new Home();
    const { phone, tabId } = await used(home);
    await phone.go(tabId, b);
    const next = await killed(phone, home);
    const gone = createId("browserProfile");
    next.tabs.updateDeviceTabs((d) =>
      opened(
        d,
        TabSchema.parse({
          ...next.tabs.get(tabId)!,
          tabId: createLocalTabId(),
          generation: undefined,
          profile: { profileId: gone, name: "Gone" },
        }),
      ),
    );
    expect(next.tabs.strip.ordered).toHaveLength(2);
    await answered(next);
    expect(next.told().flatMap((input) => input.tabs)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ tabId, url: b }),
        expect.objectContaining({ profileId: gone }),
      ]),
    );
    expect(home.rows.get(tabId)?.url).toBe(b);
    // With no profile, no Home that knows it and no page, it can open nowhere.
    expect(next.tabs.strip.ordered).toEqual([tabId]);
    next.end();
  });

  it("opens a page kept here with no Home, and never again when the Home answers", async () => {
    const home = new Home();
    const { phone, tabId } = await used(home);
    const next = await killed(phone, home);
    const create = vi.spyOn(next.native, "createLocalTab");
    await next.show(tabId);
    expect(create).toHaveBeenCalledOnce();
    expect(create.mock.calls[0]![0]).toMatchObject({ tabId, url: a });
    const elsewhere = createLocalTabId();
    home.put({ tabId: elsewhere, url: c, computer: next.phone, profile: null });
    await answered(next);
    expect(next.tabs.strip.ordered).toEqual([tabId, elsewhere]);
    expect(create).toHaveBeenCalledOnce();
    expect(next.runs(tabId)).toBe(true);
    // The one page that runs here is told of, as ever, and nothing else that was shown.
    expect(next.told().map(({ tabs }) => tabs.map((tab) => tab.tabId))).toEqual([[tabId]]);
    next.end();
  });

  it("closes a page opened from the saved list once the Home's own lacks it", async () => {
    const home = new Home();
    const { phone, tabId } = await used(home);
    const next = await killed(phone, home);
    await next.show(tabId);
    expect(next.runs(tabId)).toBe(true);
    home.close(tabId);
    await answered(next);
    expect(next.runs(tabId)).toBe(false);
    expect(next.tabs.strip.ordered).toEqual([]);
    expect(home.rows.get(tabId)?.closed).toBe(true);
    next.end();
  });

  it("tells the Home nothing of another device's tabs, and closes only its own", async () => {
    const home = new Home();
    const { phone, tabId } = await used(home);
    const mac = createLocalTabId();
    home.put({
      tabId: mac,
      url: a,
      computer: { computerId: DeviceIdSchema.parse(createId("device")), name: "Mac" },
      profile: { profileId: createId("browserProfile"), name: "Work" },
    });
    await answered(phone);
    phone.connect(false);
    const next = await killed(phone, home);
    expect(next.tabs.strip.ordered).toEqual([tabId, mac]);
    expect(closeOnPhone(next.host, mac)).toBeNull();
    await answered(next);
    next.connect(false);
    await answered(next);
    expect(next.told().every((input) => input.tabs.every((tab) => tab.tabId !== mac))).toBe(true);
    next.end();
  });

  it("opens, and closes for good, a tab that was itself opened with no Home", async () => {
    const home = new Home();
    const phone = await launch(home);
    const tabId = await phone.open(a);
    const next = await killed(phone, home);
    await next.show(tabId);
    expect(next.runs(tabId)).toBe(true);
    const added = await next.open(b);
    expect(next.tabs.strip.ordered).toEqual([tabId, added]);
    await closeOnPhone(next.host, tabId);
    const last = await killed(next, home);
    await answered(last);
    expect(home.open().map((tab) => [tab.tabId, tab.url])).toEqual([[added, b]]);
    last.end();
  });

  it("tells a Home put back from a backup of the tabs it no longer has", async () => {
    const home = new Home();
    const { phone, tabId } = await used(home);
    const restored = new Home();
    expect(restored.layout().revision).toBeLessThan(home.layout().revision);
    const next = await killed(phone, restored);
    await answered(next);
    expect(restored.rows.get(tabId)).toMatchObject({ closed: false, url: a });
    // It is one of that Home's tabs from then on, and closes there as any other.
    restored.close(tabId);
    await act(() => next.host.refresh());
    expect(next.tabs.strip.ordered).toEqual([]);
    next.end();
  });

  it("keeps the running page of a tab opened again elsewhere under a new binding", async () => {
    const home = new Home();
    const { phone, tabId } = await used(home);
    home.reopen(tabId, c);
    await answered(phone);
    await phone.show(tabId);
    await phone.go(tabId, b);
    const create = vi.spyOn(phone.native, "createLocalTab");
    phone.detach();
    const detach = bindLocalTabs(phone.host, phone.deploymentId, phone.manager);
    await phone.settle();
    expect(phone.runs(tabId)).toBe(true);
    expect(create).not.toHaveBeenCalled();
    expect(home.rows.get(tabId)).toMatchObject({ generation: 3, url: b });
    detach();
    phone.end();
  });

  it("says after a reconnect only what runs here, and what the Home has otherwise", async () => {
    const home = new Home();
    const { phone, tabId: atRest } = await used(home);
    const phone2 = await killed(phone, home);
    const running = await phone2.open(b);
    await answered(phone2);
    phone2.sync.mockClear();
    phone2.connect(false);
    await answered(phone2);
    const told = () => phone2.told().map(({ tabs }) => tabs.map((tab) => tab.tabId));
    expect(told()).toEqual([[running]]);
    // A report of an earlier connection reached the Home late.
    home.put({ tabId: atRest, url: c });
    await act(() => phone2.host.refresh());
    await phone2.settle();
    expect(told()).toEqual([[running], [atRest]]);
    expect(home.rows.get(atRest)?.url).toBe(a);
    phone2.end();
  });

  it("opens a tab named by the device saved after the first list arrived", async () => {
    const home = new Home();
    const { phone, tabId } = await used(home);
    const id = DeviceIdSchema.parse(createId("device"));
    home.put({ tabId, computer: { computerId: id, name: "Phone" } });
    await act(() => phone.host.refresh());
    const next = await killed(phone, home);
    next.tabs.deviceTabs!.deviceId = id;
    await next.show(tabId);
    expect(next.runs(tabId)).toBe(true);
    expect(next.tabs.get(tabId)?.computer.computerId).toBe(id);
    next.end();
  });

  it("knows its own tabs by its Runner, whatever device the Home says that is", async () => {
    const home = new Home();
    const { phone, tabId } = await used(home);
    const next = await killed(phone, home);
    await next.show(tabId);
    const device = { computerId: DeviceIdSchema.parse(createId("device")), name: "Phone" };
    next.host.getSnapshot().machines.push({
      id: device.computerId,
      name: device.name,
      selfRunnerId: next.manager.runnerId,
    } as never);
    home.put({ tabId, computer: device });
    await answered(next);
    expect(next.runs(tabId)).toBe(true);
    next.end();
  });
});
