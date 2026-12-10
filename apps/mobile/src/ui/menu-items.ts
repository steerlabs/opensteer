/**
 * Ids for the items of a native menu that can change while it is open. A press is reported by
 * id after the menu was drawn, and by then the list may have been replaced: each id names the
 * list it was built from, so a press from an older list runs nothing rather than whatever item
 * now sits at its place.
 */

const lists = new WeakMap<readonly unknown[], number>();
let next = 0;

/** The id of `items[index]`, for this list only. */
export function menuItemId(items: readonly unknown[], index: number): string {
  let list = lists.get(items);
  if (list === undefined) lists.set(items, (list = ++next));
  return `${list}:${index}`;
}

/** The item `id` names, when it was built from `items` itself. */
export function menuItemAt<T>(items: readonly T[], id: string): T | undefined {
  const [list, index] = id.split(":");
  return list === String(lists.get(items)) ? items[Number(index)] : undefined;
}
