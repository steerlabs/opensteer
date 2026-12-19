import { it, expect, vi } from "vitest";
import { sql } from "kysely";
import { hostedFixture, page } from "./hosted-browser.test-support.js";

it("keeps the Mac beside hosted pages across watch, cancel, confirmed close, delayed hints and reopen", async () => {
  const f = await hostedFixture();
  try {
    const mac = await f.local();
    const tab = page("first");
    const visit = {
      tabId: tab.id,
      documentId: "doc",
      visitId: "v",
      url: tab.url,
      title: "Test",
      typed: true,
    };
    const hint = { ...f.empty, tabs: [tab, page("last")], visits: [visit] };
    await f.catalog.hint(hint);
    await f.catalog.hint(hint);
    expect(await f.visits()).toBe(1);
    expect(await f.catalog.watch(f.id("first"))).toBe("first");
    await f.catalog.hint(f.empty);
    expect(await f.order()).toEqual([mac, f.id("first"), f.id("last")]);
    await f.catalog.hint({ ...f.empty, closed: ["first"] });
    await f.catalog.hint(hint);
    expect(await f.order()).toEqual([mac, f.id("last")]);
    const { tabs, ownerId } = f.catalog;
    expect((await tabs.reopen(ownerId, undefined, "restore")).tabIds).toEqual([f.id("first")]);
    expect(await f.order()).toEqual([mac, f.id("last")]);
    // The agent can observe the newly created page before the frame names its restore entry.
    await f.catalog.targets([{ ...page("replacement"), targetId: "changed" }]);

    await f.catalog.hint({
      ...f.empty,
      tabs: [page("replacement")],
      reopened: { from: f.id("first"), id: "replacement" },
    });
    expect(await f.order()).toEqual([mac, f.id("replacement"), f.id("last")]);
    expect(await tabs.get(ownerId, f.id("first"), true)).toBeFalsy();
    await f.catalog.hint({ ...f.empty, tabs: [page("first")] });
    expect(await f.order()).toEqual([mac, f.id("replacement"), f.id("last")]);
    expect(await f.visits()).toBe(1);
  } finally {
    await f.close();
  }
});

it("does not replace a current CDP document with a delayed frame hint", async () => {
  const f = await hostedFixture();
  try {
    const old = page("first"),
      current = { ...old, title: "New", url: "https://example.test/new", documentId: "new" };
    const id = f.id(old.id);
    await f.catalog.hint({ ...f.empty, tabs: [old] });
    await f.catalog.targets([{ ...current, targetId: "live" }]);
    const reply = await f.catalog.hint({ ...f.empty, tabs: [old] });
    expect(await f.catalog.binding(id)).toMatchObject({
      documentId: "new",
      title: current.title,
      url: current.url,
    });
    expect(await f.catalog.target(id, "new")).toBe("live");
    expect(reply.tabIds).not.toContain(id);
  } finally {
    await f.close();
  }
});

it("serializes a hosted restore with a competing close and ignores the stale list", async () => {
  const f = await hostedFixture();
  try {
    const { catalog, empty, id } = f;
    const { tabs, ownerId } = catalog;
    await catalog.hint({ ...empty, tabs: [page("first"), page("last")] });
    await catalog.hint({ ...empty, closed: ["first"] });
    await tabs.reopen(ownerId, id("first"), "restore");
    const held = Promise.withResolvers<void>();
    const close = tabs.close(ownerId, [id("last")], "close", async (tx) => {
      held.resolve();
      // Observe the restore waiting on this transaction before releasing the layout.
      await vi.waitFor(
        async () => {
          const wait = await sql<{ blocked: boolean }>`
          select exists(select from pg_locks
            where not granted and pg_backend_pid() = any(pg_blocking_pids(pid))) as blocked
        `.execute(tx);
          expect(wait.rows[0]?.blocked).toBe(true);
        },
        { interval: 10, timeout: 3000 },
      );
    });
    const restore = held.promise.then(() =>
      catalog.hint({
        ...empty,
        tabs: [page("replacement"), page("last")],
        reopened: { from: id("first"), id: "replacement" },
      }),
    );
    await Promise.all([close, restore]);
    expect(await f.order()).toEqual([id("replacement")]);
    expect(await tabs.get(ownerId, id("first"), true)).toBeFalsy();
    expect((await tabs.get(ownerId, id("last"), true))?.closedAt).toBeTruthy();
  } finally {
    await f.close();
  }
});

it.each([{ ids: ["hosted"] }, { ids: ["hosted", "other"] }])(
  "closes Guest and hosted tabs in lock order for $ids",
  async ({ ids }) => {
    const f = await hostedFixture();
    try {
      const guest = await f.local();
      const { tabs, ownerId } = f.catalog;
      await f.catalog.hint({ ...f.empty, tabs: ids.map(page) });
      await tabs.close(ownerId, [guest, ...ids.map(f.id).reverse()], "mixed-close");
      expect(await f.order()).toEqual([]);
      expect(await tabs.get(ownerId, guest, true)).toBeFalsy();
      expect((await tabs.get(ownerId, f.id("hosted"), true))?.closedAt).toBeTruthy();
    } finally {
      await f.close();
    }
  },
);

it("keeps a lost guest pin asleep across devices and replaces it once in the same place", async () => {
  const f = await hostedFixture();
  try {
    const { catalog, empty, id } = f;
    const { tabs, ownerId } = catalog;
    const local = await f.local();
    await catalog.hint({ ...empty, tabs: [page("old"), page("next")] });
    await tabs.organize(
      ownerId,
      { tabIds: [id("old"), id("next")], group: null, pinned: true },
      "pin",
    );
    await catalog.hint({ ...empty, tabs: [{ ...page("child"), openerId: "old" }] });
    const order = [id("old"), id("next"), id("child"), local];
    expect(await f.order()).toEqual(order);
    const before = await tabs.get(ownerId, id("old"));
    await catalog.targets([], ["old"]);
    await catalog.hint({ ...empty, closed: ["old"] });
    await catalog.hint({ ...empty, tabs: [page("old")] });
    expect(await f.order()).toEqual(order);
    expect(await tabs.get(ownerId, id("old"))).toMatchObject({
      pageBinding: null,
      generation: before!.generation + 1,
      closedAt: null,
    });
    await expect(catalog.watch(id("old"))).rejects.toThrow();
    const replacement = { ...page("new"), documentId: "fresh" };
    await catalog.targets([{ ...replacement, targetId: "new-target" }]);
    const reopened = { ...empty, tabs: [replacement], reopened: { from: id("old"), id: "new" } };
    await catalog.hint(reopened);
    await catalog.hint(reopened);
    await catalog.hint({ ...empty, closed: ["old"] });
    expect(await f.order()).toEqual([id("new"), ...order.slice(1)]);
    expect(await tabs.isPinned(ownerId, id("new"))).toBe(true);
    expect(await tabs.get(ownerId, id("new"))).toMatchObject({ openedBy: before!.openedBy });
    expect(await catalog.binding(id("new"))).toMatchObject({ documentId: "fresh" });
    expect(await tabs.get(ownerId, id("old"), true)).toBeFalsy();
    await catalog.hint({ ...empty, closed: ["new"], personClosed: ["new"] });
    expect(await f.order()).toEqual(order.slice(1));
    expect((await tabs.get(ownerId, id("new"), true))?.closedPosition).toMatchObject({
      pinned: true,
      beforeTabId: id("next"),
    });
  } finally {
    await f.close();
  }
});
