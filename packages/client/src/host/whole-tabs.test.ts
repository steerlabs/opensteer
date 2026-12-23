import { BrowserSessionIdSchema, TabIdSchema, type Tab, type TabId } from "@opensteer/core";
import { InventoryHistory } from "@opensteer/protocol/inventory-history";
import { expect, it } from "vitest";
import { tabFixture } from "../test-support/tab-fixtures.js";
import { wholeTabs, type WholeTabs } from "./whole-tabs.js";

/*
 * An app is told only what changed, and everything in it is given the whole list. If the two ever
 * differ from what the Host would have sent whole, the app is wrong until it is started again.
 */
type Row = { readonly id: string; readonly tab: Tab; readonly sessionId: string | null };
const page = (rows: readonly Row[]): WholeTabs => ({
  kind: "tab",
  tabs: {
    tabs: rows.map(({ tab }) => tab),
    layout: { revision: 0, items: [] },
    complete: true,
  },
  pageSessions: Object.fromEntries(
    rows.flatMap(({ id, sessionId }) =>
      sessionId ? [[id as TabId, BrowserSessionIdSchema.parse(sessionId)]] : [],
    ),
  ),
});
const session = () => `bsn_${crypto.randomUUID()}`;
const row = (id: string, title: string, sessionId: string | null = session()): Row => ({
  id,
  sessionId,
  tab: tabFixture({ tabId: TabIdSchema.parse(id), title }),
});
const plain = ({ pageSessions, tabs }: WholeTabs) => ({
  sessions: pageSessions,
  tabs: Object.fromEntries(tabs.tabs.map((tab) => [tab.tabId, tab])),
  complete: tabs.complete,
});

it("is always the list the Host would have sent whole", () => {
  let seed = 11;
  const random = (below: number) => (seed = (seed * 48_271) % 2_147_483_647) % below;
  const history = new InventoryHistory<Row>();
  const host = new Map(Array.from({ length: 30 }, (_, at) => [`t${at}`, row(`t${at}`, "First")]));
  const read = () => history.record([...host.values()].sort((a, b) => (a.id < b.id ? -1 : 1)));
  let held = { state: read().state, data: wholeTabs([page(read().rows)]) };
  for (let step = 0; step < 1_500; step++) {
    const id = `t${random(40)}`;
    const now = host.get(id);
    const what = random(5);
    if (what === 0) host.delete(id);
    else if (what === 1 && now) host.set(id, { ...now, sessionId: random(3) ? session() : null });
    else host.set(id, row(id, `Title ${random(3)}`));
    if (random(4)) continue;
    const inventory = read();
    const { changed, removed } = history.changes(held.state, inventory)!;
    held = {
      state: inventory.state,
      data: wholeTabs([page(changed)], { since: held.data, removed }),
    };
    expect(plain(held.data)).toEqual(plain(page(inventory.rows)));
  }
});

it("keeps every tab that did not change the very row it was, so nothing is drawn again for it", () => {
  const since = wholeTabs([page([row("a", "A"), row("b", "B")]), page([row("c", "C")])]);
  const next = wholeTabs([page([row("b", "Changed")])], { since, removed: ["a"] });
  expect(next.tabs.tabs.map(({ title }) => title)).toEqual(["Changed", "C"]);
  expect(next.tabs.tabs[1]).toBe(since.tabs.tabs[2]);
  // What was held is not touched: another read may still build on it.
  expect(since.tabs.tabs).toHaveLength(3);
});
