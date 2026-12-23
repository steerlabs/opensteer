import { expect, it } from "vitest";
import { inventoryChangesMaxRows, InventoryHistory } from "./inventory-history.js";

/*
 * What can go wrong: a reader that is told only what changed ends up holding something the Host
 * does not, because a change was missed, came back, or was told against the wrong inventory.
 */

type Row = { readonly id: string; readonly title: string; readonly at?: number };
const row = (id: string, title = id): Row => ({ id, title });

/** What a reader holds after taking in an answer. */
function take(held: readonly Row[], changes: { changed: readonly Row[]; removed: string[] }) {
  const rows = new Map(held.map((each) => [each.id, each]));
  for (const id of changes.removed) rows.delete(id);
  for (const each of changes.changed) rows.set(each.id, each);
  return [...rows.values()].sort((a, b) => (a.id < b.id ? -1 : 1));
}

it("tells only the row that changed, the one that came and the one that went", () => {
  const history = new InventoryHistory<Row>();
  const first = history.record([row("a"), row("b"), row("c")]);
  const next = history.record([row("a"), row("b", "Renamed"), row("d")]);
  expect(history.changes(first.state, next)).toEqual({
    changed: [row("b", "Renamed"), row("d")],
    removed: ["c"],
  });
  expect(history.changes(next.state, next)).toEqual({ changed: [], removed: [] });
});

it("keeps its name, and the rows it has, when a read finds nothing new", () => {
  const history = new InventoryHistory<Row>();
  const first = history.record([row("a"), row("b")]);
  expect(history.record([row("a"), row("b")])).toBe(first);
  const next = history.record([row("a"), row("b", "Renamed")]);
  expect(next.state).not.toBe(first.state);
  expect(next.rows[0]).toBe(first.rows[0]);
});

it("knows no inventory of another boot, nor one long past", () => {
  const history = new InventoryHistory<Row>();
  const old = history.record([row("a")]);
  const other = new InventoryHistory<Row>();
  const elsewhere = other.record([row("a")]);
  expect(history.changes(elsewhere.state, old)).toBeUndefined();
  let latest = old;
  for (let at = 0; at < 300; at++) latest = history.record([{ ...row("a"), at }]);
  expect(history.at(old.state)).toBeUndefined();
  expect(history.changes(old.state, latest)).toBeUndefined();
});

it("answers with nothing to go on when too much changed, whichever way", () => {
  const history = new InventoryHistory<Row>();
  const rows = (count: number) => Array.from({ length: count }, (_, at) => row(`t${at}`));
  const empty = history.record([]);
  const most = history.record(rows(inventoryChangesMaxRows));
  expect(history.changes(empty.state, most)?.changed).toHaveLength(inventoryChangesMaxRows);
  const more = history.record(rows(inventoryChangesMaxRows + 1));
  expect(history.changes(empty.state, more)).toBeUndefined();
  expect(history.changes(more.state, history.record([]))).toBeUndefined();
});

it("leaves every reader with exactly what the Host holds, however far behind each one fell", () => {
  // A fixed sequence, so a failure is the same failure each time.
  let seed = 7;
  const random = (below: number) => {
    seed = (seed * 48_271) % 2_147_483_647;
    return seed % below;
  };
  const history = new InventoryHistory<Row>();
  const host = new Map<string, Row>(
    Array.from({ length: 40 }, (_, at) => [`t${at}`, row(`t${at}`)] as const),
  );
  const sorted = () => [...host.values()].sort((a, b) => (a.id < b.id ? -1 : 1));
  let latest = history.record(sorted());
  const readers = Array.from({ length: 5 }, () => ({ state: latest.state, rows: latest.rows }));
  let told = 0;
  for (let step = 0; step < 2_000; step++) {
    const id = `t${random(60)}`;
    // Titles come back often, so rows change and change back between two reads.
    if (random(4) === 0) host.delete(id);
    else host.set(id, row(id, `title ${random(3)}`));
    latest = history.record(sorted());
    const reader = readers[random(readers.length)]!;
    if (random(3) !== 0) continue;
    const changes = history.changes(reader.state, latest);
    reader.rows = changes ? take(reader.rows, changes) : latest.rows;
    reader.state = latest.state;
    if (changes) told++;
    expect(reader.rows).toEqual(sorted());
  }
  expect(told).toBeGreaterThan(500);
});
