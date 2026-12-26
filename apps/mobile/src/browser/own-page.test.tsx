// @vitest-environment happy-dom
import { createId, createLocalTabId, TabSchema, type Tab } from "@opensteer/core";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { localTabsFixture } from "./local-tabs.test-support.js";
import { closeOnPhone, localTabStarting, useOwnPage, useTabChrome } from "./local-tabs.js";

afterEach(() => vi.useRealTimers());

/** A phone just launched again: the Home's row of its tab is all that is left of the page. */
async function relaunched(patch: Partial<Tab> = {}) {
  const f = await localTabsFixture();
  const now = new Date().toISOString();
  const row = TabSchema.parse({
    tabId: createLocalTabId(),
    kind: "page",
    computer: { computerId: f.guest.computerId, name: "Phone" },
    state: "unavailable",
    unavailableCode: "computer-offline",
    unavailableReason: "This computer is offline.",
    title: "Saved page",
    url: "https://saved.example/deep",
    groupId: null,
    openedBy: "person",
    usedBy: [],
    profile: { profileId: f.binding.profileId, name: "Saved" },
    generation: 7,
    createdAt: now,
    updatedAt: now,
    ...patch,
  });
  f.tabs.seed({
    tabs: [row],
    layout: { revision: 2, items: [{ kind: "tab", tabId: row.tabId }] },
    complete: true,
  });
  const root = createRoot(document.createElement("div"));
  const seen: boolean[] = [];
  function Shown({ shown }: { readonly shown: boolean }) {
    const tab = useTabChrome(f.host, row.tabId) ?? row;
    const own = useOwnPage(f.host, tab, shown);
    seen.push(own || localTabStarting(f.host, row.tabId));
    return null;
  }
  const show = (shown = true) => act(async () => root.render(<Shown shown={shown} />));
  const end = () => {
    act(() => root.unmount());
    f.detach();
  };
  return { ...f, end, row, seen, show };
}

it("opens a kept page again on this phone from its row, with no Home and no connection", async () => {
  const f = await relaunched();
  try {
    const create = vi.spyOn(f.native, "createLocalTab");
    await f.show();
    expect(f.seen[0]).toBe(true);
    expect(create).toHaveBeenCalledOnce();
    expect(create.mock.calls[0]![0]).toMatchObject({ tabId: f.row.tabId, url: f.row.url });
    expect(f.manager.getTabPresentation(f.row.tabId)).toMatchObject({
      profileId: f.binding.profileId,
    });
    expect(f.tabs.get(f.row.tabId)).toMatchObject({ state: "open", url: f.row.url });
    expect(f.tabs.strip.ordered).toEqual([f.row.tabId]);
    // The Home is told of the same tab, never of a second one.
    f.connect(true);
    await vi.advanceTimersByTimeAsync(100);
    const [sent, ...rest] = f.sync.mock.calls[0]![0].tabs;
    expect(rest).toEqual([]);
    // The generation is the one its row had: the Home takes the tab's new addresses, and still
    // refuses them once the tab was closed and opened again elsewhere.
    expect(sent).toMatchObject({ tabId: f.row.tabId, url: f.row.url, generation: 7 });
    await f.show();
    expect(create).toHaveBeenCalledOnce();
  } finally {
    f.end();
  }
});

it.each([
  ["another computer's page", { computer: { computerId: createId("device"), name: "Mac" } }],
  [
    "a profile this phone does not hold",
    { profile: { profileId: createId("browserProfile"), name: "Other" } },
  ],
  [
    "an agent's Guest page",
    { openedBy: { connectionId: createId("agentConnection") }, profile: null },
  ],
] as unknown as [string, Partial<Tab>][])("leaves %s to the Home", async (_name, patch) => {
  const f = await relaunched(patch);
  try {
    const create = vi.spyOn(f.native, "createLocalTab");
    await f.show();
    expect(f.seen).not.toContain(true);
    expect(create).not.toHaveBeenCalled();
  } finally {
    f.end();
  }
});

it("leaves a page this phone cannot open to the Home until the connection changes", async () => {
  const f = await relaunched();
  try {
    const create = vi.spyOn(f.native, "createLocalTab").mockRejectedValue(new Error("No storage"));
    f.connect(true);
    await f.show();
    await f.show(false);
    await f.show();
    expect(create).toHaveBeenCalledOnce();
    expect(f.seen.at(-1)).toBe(false);
    expect(f.tabs.get(f.row.tabId)).toMatchObject({ title: "Saved page" });
    create.mockRestore();
    await act(async () => f.connect(false));
    expect(f.native.tabs.has(f.row.tabId)).toBe(true);
  } finally {
    f.end();
  }
});

it("tries a page that could not open again when its tab is shown again, with no Home", async () => {
  const f = await relaunched();
  try {
    const create = vi.spyOn(f.native, "createLocalTab").mockRejectedValue(new Error("No storage"));
    await f.show();
    await f.show();
    // Once, however often the screen draws meanwhile.
    expect(create).toHaveBeenCalledOnce();
    create.mockRestore();
    await f.show(false);
    await f.show();
    expect(f.native.tabs.has(f.row.tabId)).toBe(true);
  } finally {
    f.end();
  }
});

it("closes a tab for good while its page is still opening again", async () => {
  const f = await relaunched();
  try {
    const gate = Promise.withResolvers<void>();
    const create = f.native.createLocalTab.bind(f.native);
    vi.spyOn(f.native, "createLocalTab").mockImplementation(async (input) => {
      await gate.promise;
      return create(input);
    });
    await f.show();
    const closing = closeOnPhone(f.host, f.row.tabId);
    expect(f.tabs.get(f.row.tabId)).toBeUndefined();
    gate.resolve();
    await closing;
    await f.show();
    expect(f.native.tabs.has(f.row.tabId)).toBe(false);
    f.connect(true);
    await vi.advanceTimersByTimeAsync(100);
    expect(f.sync.mock.calls[0]![0].closedTabs?.map(({ tabId }) => tabId)).toEqual([f.row.tabId]);
  } finally {
    f.end();
  }
});

it("never opens again a tab the person closed", async () => {
  const f = await relaunched();
  try {
    await f.show();
    await closeOnPhone(f.host, f.row.tabId);
    await f.show();
    expect(f.native.tabs.has(f.row.tabId)).toBe(false);
    // Nor for an agent whose Home has not heard of the close yet.
    await f.manager.openLocalTab({
      tabId: f.row.tabId,
      identity: { kind: "profile", profileId: f.binding.profileId },
      url: f.row.url!,
    });
    await vi.waitFor(() => expect(f.native.tabs.has(f.row.tabId)).toBe(false));
    expect(f.tabs.get(f.row.tabId)).toBeUndefined();
    expect(f.tabs.deviceTabs?.records.get(f.row.tabId)?.closed).toBe(true);
  } finally {
    f.end();
  }
});
