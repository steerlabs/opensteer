import { equal } from "./keyed-stream.js";

/** An inventory exactly as one read found it. */
export interface Inventory<Row> {
  /** Names it to a reader, who sends it back to ask what changed since. */
  readonly state: string;
  readonly rows: readonly Row[];
}

/** Past this many changed or removed rows, a reader is sent the inventory itself. */
export const inventoryChangesMaxRows = 100;

/** How many inventories back a reader can be and still be told only what changed. */
const heldInventories = 256;

/**
 * The last inventories read, so a reader that names the one it holds is sent only what changed
 * since. Each read is compared with the one before it: nothing that changes a row has to say which
 * row it changed, so no change can be forgotten. Inventories share the rows that did not change,
 * and one from another boot is not known here.
 */
export class InventoryHistory<Row extends { readonly id: string }> {
  readonly #boot = crypto.randomUUID().slice(0, 8);
  readonly #held = new Map<string, Inventory<Row>>();
  #latest: Inventory<Row> | undefined;
  #reads = 0;

  /** Takes in what a read found. One that changed nothing is the inventory already held. */
  record(found: readonly Row[]): Inventory<Row> {
    const latest = this.#latest;
    const before = new Map(latest?.rows.map((row) => [row.id, row]));
    const rows = found.map((row) => {
      const held = before.get(row.id);
      return held && equal(held, row) ? held : row;
    });
    if (latest?.rows.length === rows.length && rows.every((row, at) => row === latest.rows[at]))
      return latest;
    const inventory = { state: `${this.#boot}.${++this.#reads}`, rows };
    this.#latest = inventory;
    this.#held.set(inventory.state, inventory);
    if (this.#held.size > heldInventories) this.#held.delete(this.#held.keys().next().value!);
    return inventory;
  }

  at(state: string): Inventory<Row> | undefined {
    return this.#held.get(state);
  }

  /**
   * What takes a reader from `since` to `inventory`, or undefined when `since` is not known or too
   * much changed: the reader is then sent the inventory itself.
   */
  changes(since: string, inventory: Inventory<Row>) {
    const held = this.#held.get(since);
    if (!held) return undefined;
    const before = new Map(held.rows.map((row) => [row.id, row]));
    const changed = inventory.rows.filter((row) => before.get(row.id) !== row);
    for (const { id } of inventory.rows) before.delete(id);
    const removed = [...before.keys()];
    return Math.max(changed.length, removed.length) > inventoryChangesMaxRows
      ? undefined
      : { changed, removed };
  }
}
